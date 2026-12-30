import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeStore } from '../router/runner.test-support'
import type { LedgerStore } from '../ledger/store'
import type { StopAdmission } from '../watchdog/stop-and-settle'
import { watchdogOf, type WatchdogReason } from '../watchdog/watchdog-facts'
import { runLookPassOnce } from './look-pass'
import { MINUTE, NOW, inputFor, outcome, project, run } from './look-test-support'

/**
 * Closing a look on its report instead of on its awake cap (M5 §4.15): the pass must see the report as
 * a ledger fact, wait for the run to go quiet, and refuse to close on anything less.
 */

/** Directories this suite planted a report in, so `afterEach` removes exactly what it made. */
const reportDirs: string[] = []

function lookWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-look-report-'))
  reportDirs.push(dir)
  return dir
}

function writeReport(cwd: string, runId: string, body: string | Record<string, unknown>): void {
  const file = join(cwd, '.orca', 'steward', 'reports', `${runId}.json`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
}

function settledReport(cwd: string, runId: string): void {
  writeReport(cwd, runId, {
    runId,
    summary: 'looked around',
    commands: [{ command: 'pnpm test', exitCode: 0 }],
    risks: ''
  })
}

/** Read back through the ledger's own reader, so an unrecognized reason cannot pass as itself. */
function closedAs(store: LedgerStore, runId: string): WatchdogReason | null {
  return watchdogOf(store, runId)
}

function reportRecorded(store: LedgerStore, runId: string): boolean {
  return store.listEvents(runId).some((event) => event.kind === 'report')
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
  for (const dir of reportDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('look pass closing on a landed report', () => {
  it('closes a look once its report has landed and stayed quiet, without waiting for the cap', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'quiet', 'running', cwd)
    settledReport(cwd, 'quiet')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('quiet')?.state).toBe('running')
    expect(reportRecorded(store, 'quiet')).toBe(true)
    vi.setSystemTime(NOW + 4 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('quiet')?.state).toBe('failed')
    expect(closedAs(store, 'quiet')).toBe('look-report')
    // An ordinary close is not a nightly card: the termination record carries the fact.
    expect(
      store.listProjectEvents('p1').filter((event) => event.dedupeKey?.startsWith('look-timeout'))
    ).toEqual([])
    // And the streak still waits for the settlement, exactly as a cap kill's does (§4.6).
    expect(store.getLookState('p1')?.failureStreak).toBe(0)
  })

  it('rechecks the file every pass, so a report that vanished after being recorded closes nothing', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'vanished', 'running', cwd)
    settledReport(cwd, 'vanished')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    expect(reportRecorded(store, 'vanished')).toBe(true)
    // The recorded row says a report was there once. What the pass acts on is whether this run can
    // still be charged for one, so the file is read again rather than remembered.
    rmSync(join(cwd, '.orca', 'steward', 'reports', 'vanished.json'))
    vi.setSystemTime(NOW + 5 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('vanished')?.state).toBe('running')
    expect(closedAs(store, 'vanished')).toBeNull()
  })

  it('leaves a look alone while its fresh report is younger than one tick', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'fresh', 'running', cwd)
    settledReport(cwd, 'fresh')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('fresh')?.state).toBe('running')
    expect(closedAs(store, 'fresh')).toBeNull()
  })

  it('counts a command written in the same millisecond as the report as activity', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'same', 'running', cwd)
    settledReport(cwd, 'same')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    const report = store.listEvents('same').findLast((event) => event.kind === 'report')
    expect(report).toBeDefined()
    // The clock is a millisecond one: a verify that finishes exactly as the report row is written
    // shares its `at`, so only the ledger's own order shows that this run was still producing.
    store.appendEvent({
      runId: 'same',
      kind: 'command',
      payload: JSON.stringify({ command: 'pnpm build', exitCode: 0 }),
      at: report?.at ?? NOW + 3 * MINUTE
    })
    vi.setSystemTime(NOW + 5 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('same')?.state).toBe('running')
    expect(closedAs(store, 'same')).toBeNull()
  })

  it('lets one run’s unreadable report cost that run only, not the whole pass', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'locked', 'running', cwd)
    settledReport(cwd, 'locked')
    run(store, 'later', 'failed')
    outcome(store, 'later', 'evidence-passed')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const append = store.appendEvent.bind(store)
    vi.spyOn(store, 'appendEvent').mockImplementation((event) => {
      // Only the report row is poisoned: the classifier and the day slot keep their own writes, so a
      // red run here means the whole pass went down, not that some unrelated write tripped.
      if (event.kind === 'report') {
        throw new Error('database is locked')
      }
      return append(event)
    })
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    // If the read failure escaped, this await rejects and the day's remaining work is skipped with it.
    await expect(runLookPassOnce(input)).resolves.toBeDefined()
    expect(store.getRun('locked')?.state).toBe('running')
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('look run locked'),
      expect.anything()
    )
    // The rest of the tick still ran: the terminal look was still classified.
    expect(store.getLookState('p1')?.lastClassifiedRunId).toBe('later')
    error.mockRestore()
  })

  it('retries a report close the host refused, and asks nobody while the cap is still ahead', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'refused', 'running', cwd)
    settledReport(cwd, 'refused')
    const stopRun = vi.fn(async (_runId: string): Promise<StopAdmission> => ({
      stopped: false,
      kind: 'failed'
    }))
    const { input } = inputFor(store, { stopRun })
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    // The report row is younger than a tick, so the pass has not asked the host to stop yet.
    expect(stopRun).not.toHaveBeenCalled()
    vi.setSystemTime(NOW + 5 * MINUTE)
    await runLookPassOnce(input)
    expect(stopRun).toHaveBeenCalledTimes(1)
    vi.setSystemTime(NOW + 7 * MINUTE)
    await runLookPassOnce(input)
    // Refused is transient by contract: every pass asks again, no card goes out, and the streak is
    // untouched because the run is still in flight — none of which is true of a run nobody tried to stop.
    expect(stopRun).toHaveBeenCalledTimes(2)
    expect(store.getRun('refused')?.state).toBe('running')
    expect(closedAs(store, 'refused')).toBeNull()
    expect(store.listProjectEvents('p1')).toEqual([])
    expect(store.getLookState('p1')?.failureStreak).toBe(0)
  })

  it('keeps a look running when it records a command after its report landed', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'liar', 'running', cwd)
    settledReport(cwd, 'liar')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    // The prompt says the report is the last thing a look writes; this one wrote another command.
    store.appendEvent({
      runId: 'liar',
      kind: 'command',
      payload: JSON.stringify({ command: 'pnpm lint', exitCode: 0 }),
      at: NOW + 3 * MINUTE + 30_000
    })
    vi.setSystemTime(NOW + 5 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('liar')?.state).toBe('running')
    expect(closedAs(store, 'liar')).toBeNull()
  })

  it('keeps a look running when a bypassed command follows the report', async () => {
    const store = makeStore()
    project(store)
    const cwd = lookWorkspace()
    run(store, 'bypass', 'running', cwd)
    settledReport(cwd, 'bypass')
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    store.appendEvent({
      runId: 'bypass',
      kind: 'evidence-bypass',
      payload: '{}',
      at: NOW + 4 * MINUTE
    })
    vi.setSystemTime(NOW + 5 * MINUTE)
    await runLookPassOnce(input)
    expect(store.getRun('bypass')?.state).toBe('running')
  })

  it('does not close a look on a report that is missing, half written, or another run’s', async () => {
    const store = makeStore()
    project(store)
    const missing = lookWorkspace()
    const half = lookWorkspace()
    const foreign = lookWorkspace()
    run(store, 'missing', 'running', missing)
    run(store, 'half', 'running', half)
    run(store, 'foreign', 'running', foreign)
    writeReport(half, 'half', '{"runId":"half","summary":"loo')
    writeReport(foreign, 'foreign', {
      runId: 'someone-else',
      summary: 'x',
      commands: [],
      risks: ''
    })
    const { input } = inputFor(store)
    vi.setSystemTime(NOW + 3 * MINUTE)
    await runLookPassOnce(input)
    vi.setSystemTime(NOW + 5 * MINUTE)
    await runLookPassOnce(input)
    for (const id of ['missing', 'half', 'foreign']) {
      expect(store.getRun(id)?.state).toBe('running')
      expect(closedAs(store, id)).toBeNull()
    }
  })
})
