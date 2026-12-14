import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import * as s from './runner.test-support'
import { notifyToolCallExecuted } from './tool-call-wiring'

/**
 * The steward side of the tool-call fan-out: a Claude `Bash` call that **ran** becomes a run's bypass
 * evidence. Judged on the after half on purpose (measured 2026-12-14 on the macOS test machine): a
 * call the permission layer denies fires `PreToolUse` and no Post event at all, so a recorder on the
 * before half marks commands the run never executed — and the acceptance criterion speaks of
 * executed commands. The probe hook log for a denied `bash -c 'echo denied-probe'` held exactly one
 * line, `PreToolUse`.
 */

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

describe('notifyToolCallExecuted', () => {
  it('is silent, not an error, when the ledger has not booted', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    panes.ptyFor.set(PANE_KEY, 'pty-1')
    notifyToolCallExecuted({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'after',
      tool: 'Bash',
      input: { command: 'pnpm test' }
    })
    expect(error).not.toHaveBeenCalled()
  })

  it('records the call the worker really ran without verify as the bypass of its run', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    notifyToolCallExecuted({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'after',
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

  it('leaves a denied call alone: it never ran, so its line changed nothing', () => {
    // Mutation: judge the before half again → this case goes red, and every denied attempt a worker
    // makes (the natural `--help` probe) poisons a run that executed nothing outside verify.
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    notifyToolCallExecuted({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'before',
      tool: 'Bash',
      input: { command: 'orca steward --help' }
    })

    expect(store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')).toEqual([])
  })

  it('writes nothing for a call that went through verify, or for anything but Bash', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    notifyToolCallExecuted({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'after',
      tool: 'Bash',
      input: { command: 'orca steward verify -- pnpm test' }
    })
    notifyToolCallExecuted({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'after',
      tool: 'Read',
      input: { file_path: '/w/a.ts' }
    })

    expect(store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')).toEqual([])
  })

  it('writes nothing for another agent', () => {
    const { store, runId } = makeRunningRun()
    const run = { id: runId }
    panes.ptyFor.set(PANE_KEY, 'pty-1')

    notifyToolCallExecuted({
      source: 'codex',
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

    notifyToolCallExecuted({
      source: 'claude',
      paneKey: PANE_KEY,
      phase: 'after',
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
      notifyToolCallExecuted({
        source: 'claude',
        paneKey: PANE_KEY,
        phase: 'after',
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
      notifyToolCallExecuted({
        source: 'claude',
        paneKey: PANE_KEY,
        phase: 'after',
        tool: 'Bash',
        input: { command: 42 }
      })
    ).not.toThrow()
    expect(store.listEvents(run.id).filter((event) => event.kind === 'evidence-bypass')).toEqual([])
  })
})
