/**
 * What a host answered about a stop has to survive the fold into an admission (M5 §4.9, D-M5-12):
 * `ptyStopReason` is the host's own sentence about the process, and this fold is the last place that
 * still holds it before it becomes a row in the ledger. Losing it here means every later reader of
 * the ledger must re-derive which kind of proof ended a run from wording written for a person.
 */
import { describe, expect, it } from 'vitest'
import { admissionOf, PTY_STOP_REASON_MAX_CHARS } from './router-stop-run'
import type { RuntimeTerminalClose } from '../../../shared/runtime-terminal-contracts'

function closeOf(input: {
  ptyKilled: boolean
  ptyStopVerdict?: 'live' | 'unverifiable'
  ptyStopReason?: string
}): RuntimeTerminalClose {
  return {
    handle: 'terminal:1',
    tabId: 'tab-1',
    ptyKilled: input.ptyKilled,
    ...(input.ptyStopVerdict === undefined ? {} : { ptyStopVerdict: input.ptyStopVerdict }),
    ...(input.ptyStopReason === undefined ? {} : { ptyStopReason: input.ptyStopReason })
  }
}

describe("the close's answer carried into an admission", () => {
  it('carries the sentence a host gave out of a proven kill', () => {
    expect(
      admissionOf(closeOf({ ptyKilled: true, ptyStopReason: 'paneless-pty-stop:killed' }))
    ).toEqual({ stopped: true, ptyKilled: true, ptyStopReason: 'paneless-pty-stop:killed' })
  })

  it('carries the sentence a host gave out of a close it could not prove', () => {
    expect(
      admissionOf(
        closeOf({
          ptyKilled: false,
          ptyStopVerdict: 'unverifiable',
          ptyStopReason: 'its SSH provider is no longer registered'
        })
      )
    ).toEqual({
      stopped: true,
      ptyKilled: false,
      ptyStopVerdict: 'unverifiable',
      ptyStopReason: 'its SSH provider is no longer registered'
    })
  })

  it('keeps a live verdict together with the sentence that says why', () => {
    expect(
      admissionOf(
        closeOf({ ptyKilled: false, ptyStopVerdict: 'live', ptyStopReason: 'the pty is live' })
      )
    ).toEqual({
      stopped: true,
      ptyKilled: false,
      ptyStopVerdict: 'live',
      ptyStopReason: 'the pty is live'
    })
  })

  // Mutation: carry `close.ptyStopReason ?? ''` instead — an empty field reads back as "the host said
  // something, and it was nothing", which is not the same statement as the host having said nothing.
  it('invents no reason for a close that carried none', () => {
    const admission = admissionOf(closeOf({ ptyKilled: true }))
    expect('ptyStopReason' in admission).toBe(false)
    expect(admission).toEqual({ stopped: true, ptyKilled: true })
  })

  // A host that broke its own contract must not have its non-sentence persisted as a sentence either.
  it('drops an answer that is not the text a reason is', () => {
    expect(
      admissionOf({
        handle: 'terminal:1',
        tabId: 'tab-1',
        ptyKilled: false,
        // @ts-expect-error -- a host that broke its contract hands back a number where a sentence belongs
        ptyStopReason: 42
      })
    ).toEqual({ stopped: true, ptyKilled: false })
  })

  // Review batch-97 P3: `undefined` and `''` both fold into "the host said nothing", and the docstring
  // must not promise more than that. Pinned so a later reader does not add a second spelling.
  it('reads an empty answer as no answer at all', () => {
    const admission = admissionOf(
      closeOf({ ptyKilled: false, ptyStopVerdict: 'live', ptyStopReason: '' })
    )
    expect('ptyStopReason' in admission).toBe(false)
    expect(admission).toEqual({ stopped: true, ptyKilled: false, ptyStopVerdict: 'live' })
  })

  // A paired host's receipt text is external input with no bound of its own (batch-97 review P3-4): it
  // must not reach the ledger at an arbitrary length. The bound is for machine evidence — a person's own
  // dismissal note is never truncated (§4.10).
  it('bounds a host sentence before it becomes ledger text', () => {
    const unbounded = 'x'.repeat(PTY_STOP_REASON_MAX_CHARS * 3)
    const admission = admissionOf(
      closeOf({ ptyKilled: true, ptyStopReason: 'u'.repeat(PTY_STOP_REASON_MAX_CHARS) })
    )
    expect(admission).toEqual({
      stopped: true,
      ptyKilled: true,
      ptyStopReason: 'u'.repeat(PTY_STOP_REASON_MAX_CHARS)
    })
    const bounded = admissionOf(closeOf({ ptyKilled: true, ptyStopReason: unbounded }))
    expect(bounded).toEqual({
      stopped: true,
      ptyKilled: true,
      ptyStopReason: `${'x'.repeat(PTY_STOP_REASON_MAX_CHARS - 3)}...`
    })
  })

  it('ends a cut sentence on a whole character, not half of one', () => {
    // A character outside the basic plane takes two UTF-16 units. Placed so the ceiling falls inside
    // it, a cut by units alone leaves half behind: the ledger then holds a fragment no host said.
    const astral = '\u{1F600}'
    const reason = `${'x'.repeat(PTY_STOP_REASON_MAX_CHARS - 4)}${astral}${'y'.repeat(40)}`
    expect(
      admissionOf(
        closeOf({ ptyKilled: false, ptyStopVerdict: 'unverifiable', ptyStopReason: reason })
      )
    ).toEqual({
      stopped: true,
      ptyKilled: false,
      ptyStopVerdict: 'unverifiable',
      ptyStopReason: `${'x'.repeat(PTY_STOP_REASON_MAX_CHARS - 4)}...`
    })
  })
})
