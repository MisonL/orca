import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import * as s from './runner.test-support'
import { notifyPreToolUse } from './pre-tool-use-wiring'

/** The steward side of the tool-call fan-out: a Claude `Bash` call becomes a run's bypass evidence. */

const PANE_KEY = 'tab-1:4e2a1f60-0000-4000-8000-000000000007'
/** A running run on `pty-1`, in the file ledger `s.makeStore()` opens. */
function makeRunningRun(): { store: LedgerStore; runId: string } {
  const store = s.makeStore()
  s.state.store = store
  booted.store = store
  // `seedRunningRun` records the run on `pty-1`, the pty every case maps its pane to.
  s.seedRunningRun(store, { runId: 'run-1', taskId: 't1', lastEventAt: s.NOW })
  return { store, runId: 'run-1' }
}

/** The pane → pty lookup, replaced per case: production reads the process-wide map. */
const panes = vi.hoisted(() => ({ ptyFor: new Map<string, string>() }))

vi.mock('../../ipc/pty/pane/key-state', () => ({
  getPtyIdForPaneKey: (paneKey: string) => panes.ptyFor.get(paneKey)
}))
vi.mock('../ledger/ledger-singleton', () => ({
  getLedger: () => (booted as { store: unknown }).store ?? null
}))

/** The ledger the case opened, seen by the wiring through `getLedger`. */
const booted = vi.hoisted(() => ({ store: null as unknown }))

afterEach(() => {
  booted.store = null
  panes.ptyFor.clear()
  vi.restoreAllMocks()
})

describe('notifyPreToolUse', () => {
  it('is silent, not an error, when the ledger has not booted', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    panes.ptyFor.set(PANE_KEY, 'pty-1')
    notifyPreToolUse({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'before',
      tool: 'Bash',
      input: { command: 'pnpm test' }
    })
    expect(error).not.toHaveBeenCalled()
  })

  it('records a Bash call that skipped verify as the bypass of the run behind the pane', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    notifyPreToolUse({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'before',
      tool: 'Bash',
      input: { command: 'pnpm test' }
    })

    const events = store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0].payload)).toMatchObject({
      command: 'pnpm test',
      reason: 'no-verify'
    })
  })

  it('writes nothing for a call that went through verify, or for anything but Bash', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    notifyPreToolUse({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'before',
      tool: 'Bash',
      input: { command: 'orca steward verify -- pnpm test' }
    })
    notifyPreToolUse({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'before',
      tool: 'Read',
      input: { file_path: '/w/a.ts' }
    })

    expect(store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')).toEqual([])
  })

  it('writes nothing for another agent, or for the after half of a call', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    notifyPreToolUse({
      source: 'codex',
      paneKey: PANE_KEY,
      phase: 'before',
      tool: 'Bash',
      input: { command: 'pnpm test' }
    })
    notifyPreToolUse({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'after',
      tool: 'Bash',
      input: { command: 'pnpm test' }
    })

    expect(store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')).toEqual([])
  })

  it('writes nothing for a pane no run holds', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-nobody')

    notifyPreToolUse({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'before',
      tool: 'Bash',
      input: { command: 'pnpm test' }
    })

    expect(store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')).toEqual([])
  })

  it('never throws, because it runs on the agent hook path', () => {
    const { store } = makeRunningRun()
    panes.ptyFor.set(PANE_KEY, 'pty-1')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(store, 'findRunByPtyId').mockImplementation(() => {
      throw new Error('the ledger is closed')
    })

    expect(() =>
      notifyPreToolUse({
        source: 'claude',
        paneKey: PANE_KEY,
        phase: 'before',
        tool: 'Bash',
        input: { command: 'pnpm test' }
      })
    ).not.toThrow()
    expect(error).toHaveBeenCalled()
  })

  it('treats a malformed tool input as no bypass rather than failing the hook', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    expect(() =>
      notifyPreToolUse({
        source: 'claude',
        paneKey: PANE_KEY,
        phase: 'before',
        tool: 'Bash',
        input: { command: 42 }
      })
    ).not.toThrow()
    expect(store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')).toEqual([])
  })
})
