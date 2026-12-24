/**
 * What a host answered about a stop has to survive the fold into an admission (M5 §4.9, D-M5-12):
 * `ptyStopReason` is the host's own sentence about the process, and this fold is the last place that
 * still holds it before it becomes a row in the ledger. Losing it here means every later reader of
 * the ledger must re-derive which kind of proof ended a run from wording written for a person.
 */
import { describe, expect, it } from 'vitest'
import { admissionOf } from './router-stop-run'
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
})
