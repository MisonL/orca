/**
 * §6.3's upgrade card, as the detail pane words it. The window shape writes the machine marker
 * `interrupted-by-upgrade` plus `{version, resume}`; a person must read what happened, and the
 * marker itself must never reach the screen. The watchdog's own `interrupted` payloads still show
 * their written detail verbatim — that is the positive control.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { StewardProjectEventView } from '../../../../shared/steward-view-types'
import { projectEventDetail } from './steward-history-copy'

afterEach(() => {
  // Nothing mutates the language here; the hook exists so a future case that does cannot leak.
})

function interrupted(payload: Record<string, unknown>): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'interrupted',
    at: 100,
    payloadBytes: 2,
    handled: false,
    hasRun: true,
    payload: JSON.stringify(payload)
  }
}

describe('a window-shape upgrade interruption', () => {
  it('words the marker instead of showing it, and keeps the two resume answers apart', () => {
    const resumed = projectEventDetail(
      interrupted({ detail: 'interrupted-by-upgrade', runId: 'r1', version: '2.0.0', resume: true })
    )
    const fresh = projectEventDetail(
      interrupted({
        detail: 'interrupted-by-upgrade',
        runId: 'r1',
        version: '2.0.0',
        resume: false
      })
    )
    // Mutation: keep the `detail` fall-through → the raw marker is the whole answer.
    expect(resumed).not.toContain('interrupted-by-upgrade')
    expect(fresh).not.toContain('interrupted-by-upgrade')
    // The payload's own `resume` flag is the difference between "continued" and "starts over".
    expect(resumed).not.toBe(fresh)
    // The version the payload names is part of the answer, so the marker branch cannot swallow it.
    expect(resumed).toContain('2.0.0')
    expect(fresh).toContain('2.0.0')
  })

  it('still words the marker when the payload names no version', () => {
    const answer = projectEventDetail(
      interrupted({ detail: 'interrupted-by-upgrade', runId: 'r1', resume: true })
    )
    expect(answer).not.toContain('interrupted-by-upgrade')
    expect(answer.length).toBeGreaterThan(0)
  })

  it("keeps the watchdog's own interrupted detail verbatim (positive control)", () => {
    const answer = projectEventDetail(
      interrupted({
        detail: 'The host says the process is still alive',
        reason: 'stalled',
        runId: 'r1'
      })
    )
    // Mutation: word every `interrupted` event as an upgrade → a watchdog stop loses its reason.
    expect(answer).toBe('The host says the process is still alive')
  })
})
