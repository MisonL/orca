import { describe, expect, it, vi } from 'vitest'
import { begin, makeStore } from '../ledger/store-router-fixtures.test-support'
import { endUnstartedRun } from './dispatch-failure'

/**
 * `endUnstartedRun` is called with a snapshot of the run taken a moment earlier. The rollback is the
 * authority on whether that snapshot still holds; when it refuses, the snapshot is stale and the run
 * must not be written as failed on its strength.
 */

describe('endUnstartedRun', () => {
  it('ends a run nothing started, with the caller’s reason', () => {
    const s = makeStore()
    const { runId } = begin(s)
    const stale = s.getRun(runId)

    endUnstartedRun(s, stale, { reason: 'unclaimed-launch', handle: 'h1' })

    expect(s.getRun(runId)).toMatchObject({ state: 'failed', ptyId: '' })
    expect(s.listEvents(runId).at(-1)).toMatchObject({
      kind: 'failed',
      payload: JSON.stringify({ reason: 'unclaimed-launch', handle: 'h1' })
    })
  })

  it('leaves a run that gained a terminal alone, and records only a note', () => {
    const s = makeStore()
    const { runId } = begin(s)
    const stale = s.getRun(runId)
    // The launch took over after `stale` was read: the process is real.
    s.attachLaunchPty(runId, 'pty-live')

    endUnstartedRun(s, stale, { reason: 'spawn-failed' })

    // Writing `failed` here would make the ledger deny a run that is running, and nothing would ever
    // recover it: `pty_id != ''` means a process holds the session right now.
    expect(s.getRun(runId)).toMatchObject({ state: 'running', ptyId: 'pty-live' })
    expect(s.listEvents(runId).map((event) => event.kind)).not.toContain('failed')
    expect(s.listProjectEvents('p1').map((event) => event.kind)).toContain('note')
  })

  it('leaves a run someone else already ended alone, and records only a note', () => {
    const s = makeStore()
    const { runId } = begin(s)
    const stale = s.getRun(runId)
    s.finishRun(runId, 'needs-human', Date.now())

    endUnstartedRun(s, stale, { reason: 'spawn-failed' })

    // The ending is someone else's fact; this dispatch does not rewrite it.
    expect(s.getRun(runId)?.state).toBe('needs-human')
    expect(s.listEvents(runId).filter((event) => event.kind === 'failed')).toHaveLength(0)
    expect(s.listProjectEvents('p1').map((event) => event.kind)).toContain('note')
  })

  it('does nothing at all for a run that was not launching when it was read', () => {
    const s = makeStore()
    const { runId } = begin(s)
    s.attachLaunchPty(runId, 'pty-live')
    const spy = vi.spyOn(s, 'finishRun')

    endUnstartedRun(s, s.getRun(runId), { reason: 'spawn-failed' })

    expect(spy).not.toHaveBeenCalled()
    expect(s.listProjectEvents('p1')).toHaveLength(0)
  })
})
