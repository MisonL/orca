/**
 * A look owes nobody an answer (M5 §4.8, A-M5-7): every card the loop or the watchdogs would write
 * for a look task's run is suppressed at one helper, and the five writers that bypass `writeCard`
 * skip look runs themselves. The day's budget card — the project's question, not the look's — and
 * the two declared system cards (an upgrade interrupt, a stalled claim) stay. Non-look tasks keep
 * every card byte for byte; each case below carries its own control.
 */
import { describe, expect, it, vi } from 'vitest'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { ensureRunOwnsACard } from '../dispatch/dispatch-failure'
import type { DispatchArguments, StewardDispatchRuntime } from '../dispatch/dispatch-task'
import { recordSpawnedAgentLaunch, STEWARD_RUN_ENV } from '../ledger/record-launch'
import { setLedger } from '../ledger/ledger-singleton'
import type { LedgerStore } from '../ledger/store'
import { startProgressScan } from '../watchdog/progress-watchdog'
import {
  SILENT_STOP_MINUTES,
  watchdogCardKey,
  type WatchdogScanInput
} from '../watchdog/watchdog-scan'
import { startWatchdogScan } from '../watchdog/stall-watchdog'
import type { StopAdmission } from '../watchdog/stop-and-settle'
import { stopAndSettle } from '../watchdog/stop-and-settle'
import { dispatchLook, endedTrigger, seedLookRepoProject } from './look.test-support'
import { failClaim, writeCard } from './runner-records'
import { seedPassingRun } from './runner-repos.test-support'
import { runEnded } from './runner-runs.test-support'
import type { CardKind, ClaimFacts, RouterDeps } from './runner-context'
import {
  makeStore,
  makeRunner,
  NOW,
  seedProject,
  seedRunningRun,
  state
} from './runner.test-support'

/** A host that proved the process died: the only answer that lets a run be settled `failed`. */
const killed = (): Promise<StopAdmission> => Promise.resolve({ stopped: true, ptyKilled: true })
const stillLive = (): Promise<StopAdmission> =>
  Promise.resolve({ stopped: true, ptyKilled: false, ptyStopVerdict: 'live' })

/** The real store with its one launch write failing: the crash window the record must survive. */
function failingTakeover(base: LedgerStore): LedgerStore {
  const failing: LedgerStore = Object.create(base)
  failing.takeoverLaunch = (): never => {
    throw new Error('the write kept failing')
  }
  return failing
}

/** The deps a direct `writeCard`/`failClaim` call needs; every other door throws if reached. */
function depsFor(store: LedgerStore): RouterDeps {
  const unused = (): never => {
    throw new Error('this door is not part of the case')
  }
  return {
    store,
    snapshot: async () => unused(),
    draftPlan: async () => unused(),
    acceptance: async () => unused(),
    dispatch: async () => unused(),
    stopRun: async () => 'stopped',
    submit: stubSubmit
  }
}

/** The decision a direct claim reads back: fresh id, one per case. */
function claimId(store: LedgerStore, triggerId: string): number {
  return store.claimTrigger({
    projectId: 'p1',
    taskId: null,
    runId: null,
    triggerId,
    inputJson: '{}'
  }).id
}

function tickTrigger(): RouterTrigger {
  return { kind: 'tick', id: 'tick:p1:1', projectId: 'p1', now: NOW }
}

function externalTrigger(source: 'look-around' | 'github'): RouterTrigger {
  const key = source === 'look-around' ? 'look:p1:2026-12-09' : 'gh:github.com:acme/app:issue:12'
  return {
    kind: 'external',
    id: `external:${key}:a`,
    projectId: 'p1',
    source,
    summary: 'an event',
    rawRef: { source, externalId: `${key}:a` },
    plannedAt: null,
    originKey: key
  }
}

/** A look task's running run, seeded through the ledger's own dispatch write. */
function seedLookRun(store: LedgerStore): { runId: string; taskId: string } {
  const made = store.beginAttemptRun({
    decisionId: 900,
    taskId: 't-look',
    projectId: 'p1',
    goal: 'g',
    acceptanceJson: JSON.stringify({ criteria: ['w'], readonly: true }),
    attemptOf: null,
    worktreeId: 'w1',
    cwd: '/w',
    agentArgs: '',
    agentEnv: '{}',
    launchCommand: 'claude',
    taskSource: 'look-around'
  })
  store.attachLaunchPty(made.runId, 'pty-look')
  return { runId: made.runId, taskId: 't-look' }
}

/** The settlement owes the router one question per killed run (M5 §4.11); the stubs below only
 *  have to say it was asked and hand back what a settled claim answers. */
const stubSubmit = async (): Promise<unknown> => ({
  handled: true,
  decisionId: 0,
  reason: 'submitted'
})

describe('writeCard exempts look claims (M5 §4.8)', () => {
  it('writes no card for a look claim, in any kind but the day budget', () => {
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    const { runId, taskId } = seedLookRun(store)
    const claim: ClaimFacts = {
      deps: depsFor(store),
      decisionId: claimId(store, 'look-card-table'),
      trigger: tickTrigger(),
      snapshot: null,
      draft: null
    }
    const kinds: CardKind[] = [
      'decision-pending',
      'evidence-passed',
      'interrupted',
      'router-error',
      'stalled',
      'progress-stalled'
    ]
    for (const kind of kinds) {
      expect(writeCard(claim, { kind, taskId, runId, detail: 'x' })).toBeNull()
    }
    expect(store.listProjectEvents('p1')).toEqual([])

    // The day's budget card is the project's question, not the look's, and stays.
    const budget = writeCard(claim, { kind: 'budget-stop', taskId: null, runId: null, detail: 'x' })
    expect(typeof budget).toBe('number')
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['budget-stop'])
  })

  it('silences a claim whose trigger is a look even before any task row exists', () => {
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    const lookClaim: ClaimFacts = {
      deps: depsFor(store),
      decisionId: claimId(store, 'look-fail-claim'),
      trigger: externalTrigger('look-around'),
      snapshot: null,
      draft: null
    }
    // The shape a dispatch that never got a run fails in: no task, no run, the trigger all there is.
    failClaim(lookClaim, 'the host refused the launch', null, null)
    expect(
      store.listDecisions().find((d) => d.triggerId === 'look-fail-claim')?.produced
    ).toBeNull()
    expect(store.listProjectEvents('p1')).toEqual([])

    const githubClaim: ClaimFacts = {
      deps: depsFor(store),
      decisionId: claimId(store, 'github-fail-claim'),
      trigger: externalTrigger('github'),
      snapshot: null,
      draft: null
    }
    failClaim(githubClaim, 'the host refused the launch', null, null)
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['router-error'])
    expect(
      store.listDecisions().find((d) => d.triggerId === 'github-fail-claim')?.produced
    ).toMatchObject({ escalation: { kind: 'router-error' } })
  })
})

describe('a look settles without cards, end to end (M5 §4.8)', () => {
  it('leaves zero pending cards behind a passing look', async () => {
    const r = makeRunner()
    const repo = seedLookRepoProject()
    const runId = await dispatchLook(r, repo, [{ command: 'pnpm test', exitCode: 0 }])

    await r.submit(endedTrigger(runId))

    expect(state.store.getOutcome(runId)?.outcome).toBe('evidence-passed')
    // Mutation: drop the writeCard exemption → an evidence-passed card a person owes nothing about.
    expect(state.store.listProjectEvents('p1')).toEqual([])
  })

  it('records not-verified for a bypassing look with no escalation and no card', async () => {
    const r = makeRunner()
    const repo = seedLookRepoProject()
    const runId = await dispatchLook(
      r,
      repo,
      [{ command: 'pnpm test', exitCode: 0 }],
      ['evidence-bypass']
    )

    await r.submit(endedTrigger(runId))

    expect(state.store.getOutcome(runId)?.outcome).toBe('not-verified')
    const produced = state.store.listDecisions().at(-1)?.produced
    expect(produced?.outcome).toBe('not-verified')
    expect(produced?.escalation).toBeUndefined()
    expect(state.store.listProjectEvents('p1')).toEqual([])
  })

  it('leaves a plain bypassing run its router-error card, exactly as before', async () => {
    const r = makeRunner()
    seedPassingRun('r1')
    state.store.appendEvent({ runId: 'r1', kind: 'evidence-bypass', payload: '{}', at: NOW })

    await r.submit(runEnded('r1'))

    expect(state.store.getOutcome('r1')?.outcome).toBe('not-verified')
    expect(state.store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['router-error'])
  })

  it('escalates a closed look without naming a card the ledger will not hold', async () => {
    const r = makeRunner()
    seedProject()
    const { runId } = seedLookRun(state.store)
    state.store.finishRun(runId, 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })

    await r.submit(endedTrigger(runId, { cause: 'operator_close', exitCode: null }))

    expect(state.store.getOutcome(runId)?.outcome).toBe('not-verified')
    const produced = state.store.listDecisions().at(-1)?.produced
    expect(produced?.escalation).toBeUndefined()
    expect(state.store.listProjectEvents('p1')).toEqual([])
  })

  it('keeps the escalation record a plain closed run has always had', async () => {
    const r = makeRunner()
    state.store.upsertProject({
      id: 'p1',
      worktreeId: '/w',
      kind: 'git',
      permissionLevel: 'standard'
    })
    state.store.createTask({
      id: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptance: 'a',
      attemptCount: 1
    })
    state.store.startRun({
      id: 'r1',
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w',
      ptyId: 'pty-1',
      worktreeId: 'w1'
    })
    state.store.finishRun('r1', 'finished', NOW, { kind: 'finished', payload: '{}', at: NOW })

    await r.submit(runEnded('r1', { cause: 'operator_close', exitCode: null }))

    expect(state.store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['router-error'])
    expect(state.store.listDecisions().at(-1)?.produced).toMatchObject({
      escalation: { kind: 'router-error' }
    })
  })
})

describe('the watchdogs skip look runs (M5 §4.8)', () => {
  /** A look task's run, silent for the full stall window, and the host's stop double. */
  function silentLookSetup(): {
    store: LedgerStore
    stopRun: ReturnType<typeof vi.fn>
    submit: stubSubmit
    scan: WatchdogScanInput
  } {
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    store.createTask({
      id: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptance: 'a',
      attemptCount: 1,
      source: 'look-around'
    })
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - SILENT_STOP_MINUTES * 60_000
    })
    const stopRun = vi.fn(killed)
    return { store, stopRun, scan: { store, now: NOW, stopRun } }
  }

  it('neither alerts nor kills a silent look run', async () => {
    const { store, stopRun, scan } = silentLookSetup()

    // Mutation: drop the skip → a two-hour-silent look earns a stalled card and then a kill.
    expect(await startWatchdogScan(scan)).toEqual([])
    expect(stopRun).not.toHaveBeenCalled()
    expect(store.getRun('r1')?.state).toBe('running')
    expect(store.listProjectEvents('p1')).toEqual([])
  })

  it('still alerts and kills a silent plain run', async () => {
    const store = makeStore()
    seedRunningRun(store, {
      runId: 'r1',
      taskId: 't1',
      lastEventAt: NOW - SILENT_STOP_MINUTES * 60_000
    })

    expect(
      await startWatchdogScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubSubmit })
    ).toEqual(['r1'])
    expect(store.getRun('r1')?.state).toBe('failed')
    expect(store.listProjectEvents('p1').at(-1)).toMatchObject({ kind: 'interrupted' })
  })

  it('writes no progress alert for a look run whose commands all fail', async () => {
    const { store, scan } = silentLookSetup()
    // The degenerate progress the alert exists for: three failing commands in a row move the plate.
    for (let index = 0; index < 3; index += 1) {
      store.appendEvent({
        runId: 'r1',
        kind: 'command',
        payload: JSON.stringify({ command: 'pnpm test', exitCode: 1 }),
        at: NOW - (index + 1) * 60_000
      })
    }

    // Mutation: drop the skip → a look earns a progress-stalled card it will never answer.
    expect(await startProgressScan(scan)).toEqual([])
    expect(store.listProjectEvents('p1')).toEqual([])
  })

  it('still writes the progress alert for a plain run with the same streak', async () => {
    const store = makeStore()
    seedRunningRun(store, { runId: 'r1', taskId: 't1', lastEventAt: NOW - 60_000 })
    for (let index = 0; index < 3; index += 1) {
      store.appendEvent({
        runId: 'r1',
        kind: 'command',
        payload: JSON.stringify({ command: 'pnpm test', exitCode: 1 }),
        at: NOW - (index + 1) * 60_000
      })
    }

    expect(
      await startProgressScan({ store, now: NOW, stopRun: vi.fn(killed), submit: stubSubmit })
    ).toEqual([])
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['progress-stalled'])
  })

  it('stops a look run without the interrupted card, and keeps it for a plain run', async () => {
    const lookStore = makeStore()
    lookStore.upsertProject({
      id: 'p1',
      worktreeId: '/w',
      kind: 'git',
      permissionLevel: 'standard'
    })
    const look = seedLookRun(lookStore)
    const lookRun = lookStore.listRuns().find((candidate) => candidate.id === look.runId)
    if (lookRun === undefined) {
      throw new Error('the seeded look run is missing')
    }
    const stopped = await stopAndSettle({
      reask: stubSubmit,
      store: lookStore,
      run: lookRun,
      at: NOW,
      reason: 'silent',
      detail: 'the look went quiet',
      cardKey: watchdogCardKey,
      stop: killed
    })
    expect(stopped.kind).toBe('settled-failed')
    expect(lookStore.listProjectEvents('p1')).toEqual([])

    const plainStore = makeStore()
    seedRunningRun(plainStore, { runId: 'r1', taskId: 't1', lastEventAt: NOW })
    const plain = await stopAndSettle({
      reask: stubSubmit,
      store: plainStore,
      run: plainStore.listRuns()[0],
      at: NOW,
      reason: 'silent',
      detail: 'the run went quiet',
      cardKey: watchdogCardKey,
      stop: killed
    })
    expect(plain.kind).toBe('settled-failed')
    expect(plainStore.listProjectEvents('p1').map((event) => event.kind)).toEqual(['interrupted'])
  })

  it('asks nothing of a person when a look stop cannot be proven', async () => {
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    const look = seedLookRun(store)
    const lookRun = store.listRuns().find((candidate) => candidate.id === look.runId)
    if (lookRun === undefined) {
      throw new Error('the seeded look run is missing')
    }

    const outcome = await stopAndSettle({
      reask: stubSubmit,
      store,
      run: lookRun,
      at: NOW,
      reason: 'silent',
      detail: 'the look may still be alive',
      cardKey: watchdogCardKey,
      stop: stillLive
    })

    expect(outcome).toEqual({ kind: 'still-live', card: 'stop-unconfirmed' })
    expect(store.listProjectEvents('p1')).toEqual([])
  })
})

describe('the launch writers skip look runs (M5 §4.8)', () => {
  const runtime: StewardDispatchRuntime = {
    createTerminal: async () => {
      throw new Error('not part of this case')
    },
    closeTerminal: async () => undefined,
    createPreAllocatedTerminalHandle: () => 'h1'
  }

  function planFor(
    store: LedgerStore,
    taskId: string,
    runId: string
  ): {
    store: LedgerStore
    args: DispatchArguments
    runId: string
    handle: string
  } {
    return {
      store,
      args: {
        projectId: 'p1',
        taskId,
        goal: 'g',
        acceptance: { criteria: ['w'], readonly: true },
        agent: 'claude',
        permission: 'restricted',
        worktreeId: 'w1',
        cwd: '/w',
        decisionId: 1,
        runtime
      },
      runId,
      handle: 'h1'
    }
  }

  it('writes no launch-failed card for a look run that ended before its launch', () => {
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    const { runId, taskId } = seedLookRun(store)
    store.finishRun(runId, 'failed', NOW, { kind: 'failed', payload: '{}', at: NOW })

    const wrote = ensureRunOwnsACard(planFor(store, taskId, runId), store.listRuns()[0])

    // Mutation: drop the exemption → a launch-failed card for a look nobody owes an answer.
    expect(wrote).toBe(false)
    expect(store.listProjectEvents('p1')).toEqual([])
  })

  it('still writes the launch-failed card for a plain run', () => {
    const store = makeStore()
    store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
    store.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'a', attemptCount: 1 })
    store.startRun({
      id: 'r1',
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w',
      ptyId: 'pty-1',
      worktreeId: 'w1'
    })
    store.finishRun('r1', 'failed', NOW, { kind: 'failed', payload: '{}', at: NOW })

    const wrote = ensureRunOwnsACard(planFor(store, 't1', 'r1'), store.listRuns()[0])

    expect(wrote).toBe(true)
    expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['launch-failed'])
  })

  it('retires an unclaimable look dispatch without a router-error card', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const store = makeStore()
      store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
      // A look dispatch with no pty: the shape a takeover that kept failing leaves. Calling the
      // real spawn path with a write that always throws is what exercises the retire branch.
      const made = store.beginAttemptRun({
        decisionId: 900,
        taskId: 't-look',
        projectId: 'p1',
        goal: 'g',
        acceptanceJson: '{}',
        attemptOf: null,
        worktreeId: 'w1',
        cwd: '/w',
        agentArgs: '',
        agentEnv: '{}',
        launchCommand: 'claude',
        taskSource: 'look-around'
      })
      const failing = failingTakeover(store)
      setLedger(failing)
      try {
        recordSpawnedAgentLaunch({
          cwd: '/w',
          environmentId: '/w',
          worktreeId: 'w1',
          agentCommand: 'claude',
          agentArgs: '',
          agentEnv: { [STEWARD_RUN_ENV]: made.runId },
          launchCommand: 'claude',
          ptyId: 'pty-look'
        })
      } finally {
        setLedger(null)
      }

      expect(store.getRun(made.runId)?.state).toBe('failed')
      expect(store.listProjectEvents('p1')).toEqual([])
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the router-error card for a plain dispatch retired the same way', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const store = makeStore()
      store.upsertProject({ id: 'p1', worktreeId: '/w', kind: 'git', permissionLevel: 'standard' })
      store.createTask({ id: 't1', projectId: 'p1', goal: 'g', acceptance: 'a', attemptCount: 1 })
      const made = store.beginAttemptRun({
        decisionId: 901,
        taskId: 't1',
        projectId: 'p1',
        goal: 'g',
        acceptanceJson: '{}',
        attemptOf: null,
        worktreeId: 'w1',
        cwd: '/w',
        agentArgs: '',
        agentEnv: '{}',
        launchCommand: 'claude'
      })
      const failing = failingTakeover(store)
      setLedger(failing)
      try {
        recordSpawnedAgentLaunch({
          cwd: '/w',
          environmentId: '/w',
          worktreeId: 'w1',
          agentCommand: 'claude',
          agentArgs: '',
          agentEnv: { [STEWARD_RUN_ENV]: made.runId },
          launchCommand: 'claude',
          ptyId: 'pty-plain'
        })
      } finally {
        setLedger(null)
      }

      expect(store.getRun(made.runId)?.state).toBe('failed')
      expect(store.listProjectEvents('p1').map((event) => event.kind)).toEqual(['router-error'])
    } finally {
      spy.mockRestore()
    }
  })
})
