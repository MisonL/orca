/**
 * Admission for external events (M4 §5.1 / §5.3 / C-M4-21): the order of the checks is the contract,
 * because each one answers a different question and a wrong order reports the wrong reason.
 */
import { describe, expect, it } from 'vitest'
import {
  IM_CHAT_EVENTS_PER_MINUTE,
  IM_MESSAGE_MAX_UTF8_BYTES,
  admitEvent,
  type AdmissionFacts
} from './admission'
import { ADMISSION_PREREQUISITES } from './trigger-model'

const all: AdmissionFacts = {
  projectKnown: true,
  senderAllowed: true,
  chatEventsThisMinute: 0,
  messageBytes: null,
  available: { known: true, available: new Set(ADMISSION_PREREQUISITES) },
  inFlightTaskId: null
}

const state = (over: Partial<AdmissionFacts>) => admitEvent({ ...all, ...over }).state

describe('admitEvent', () => {
  it('accepts an authorized event for a known project with every prerequisite in place', () => {
    expect(state({})).toEqual({ kind: 'accepted' })
  })

  it('skips an unknown project before anything else (C-M4-1)', () => {
    // Mutation: check authorization first → an unknown project's event is recorded as
    // `not-authorized`, and a person looks for a person to allow instead of a project to open.
    expect(state({ projectKnown: false, senderAllowed: false })).toEqual({
      kind: 'skipped',
      reason: 'project-unknown'
    })
  })

  it('skips a sender that is not on the allow-list, even for a known project', () => {
    expect(state({ senderAllowed: false })).toEqual({
      kind: 'skipped',
      reason: 'not-authorized'
    })
  })

  it('does not report an unauthorized sender as merged into someone else’s task', () => {
    // Mutation: check `inFlightTaskId` first → an unauthorized message claims the object's task
    // "absorbed" it, which reads as work that happened and did not.
    expect(state({ senderAllowed: false, inFlightTaskId: 'task-7' })).toEqual({
      kind: 'skipped',
      reason: 'not-authorized'
    })
  })

  it('rate-limits a chat past its per-minute share, and not at the share', () => {
    expect(state({ chatEventsThisMinute: IM_CHAT_EVENTS_PER_MINUTE - 1 })).toEqual({
      kind: 'accepted'
    })
    expect(state({ chatEventsThisMinute: IM_CHAT_EVENTS_PER_MINUTE })).toEqual({
      kind: 'skipped',
      reason: 'rate-limited'
    })
  })

  it('skips on a missing prerequisite even for an authorized, in-share event (C-M4-21)', () => {
    // Mutation: drop the gate → an event dispatches with no watchdog/worktree/upgrade guarantee,
    // the exact case C-M4-21 exists to stop.
    const available = {
      known: true as const,
      available: new Set(ADMISSION_PREREQUISITES.filter((p) => p !== 'watchdog'))
    }
    expect(state({ available })).toEqual({ kind: 'skipped', reason: 'prerequisite-missing' })
  })

  it('reports a missing prerequisite rather than a merge when both are true', () => {
    // Mutation: check the object first → a person sees "merged" and never learns the build cannot
    // dispatch external work at all.
    const available = { known: true as const, available: new Set<never>() }
    expect(state({ available, inFlightTaskId: 'task-7' })).toEqual({
      kind: 'skipped',
      reason: 'prerequisite-missing'
    })
  })

  it('skips an event when the prerequisites in place are not recorded at all', () => {
    // The caller that forgets to record the prerequisites must fail closed: an absence of evidence
    // is not evidence that every guarantee is in place. Mutation: treat `known: false` as a full set
    // → the event dispatches behind capabilities nobody checked (C-M4-21).
    expect(state({ available: { known: false } })).toEqual({
      kind: 'skipped',
      reason: 'prerequisite-missing'
    })
  })

  it('merges an event for an object that already has a task in flight, naming that task', () => {
    expect(state({ inFlightTaskId: 'task-7' })).toEqual({ kind: 'merged', into: 'task-7' })
  })

  it('accepts a message at the byte bound and refuses one byte over it (Q-M5-7)', () => {
    expect(state({ messageBytes: IM_MESSAGE_MAX_UTF8_BYTES })).toEqual({ kind: 'accepted' })
    // Mutation: `>=` or a code-unit bound → the exact-bound event is refused or a wider one passes.
    expect(state({ messageBytes: IM_MESSAGE_MAX_UTF8_BYTES + 1 })).toEqual({
      kind: 'skipped',
      reason: 'message-too-long'
    })
  })

  it('lets the rate share answer before the length, so a flood stays rate-limited', () => {
    // Mutation: move the length gate above the share → every long message of a flood reads
    // `message-too-long` and the share never explains the burst.
    expect(
      state({
        chatEventsThisMinute: IM_CHAT_EVENTS_PER_MINUTE,
        messageBytes: IM_MESSAGE_MAX_UTF8_BYTES + 1
      })
    ).toEqual({ kind: 'skipped', reason: 'rate-limited' })
  })
})
