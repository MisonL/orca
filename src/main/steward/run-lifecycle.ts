import type { TerminalExitCause } from '../../shared/terminal/pty/lifecycle/terminal-exit-cause'
import type { RouterTrigger } from '../../shared/steward-m3-types'
import { emitStewardChanged } from './ledger/change-notifier'
import { getLedger } from './ledger/ledger-singleton'
import type { LedgerStore } from './ledger/store'
import type { RunState, StewardRun, StewardRunSummary } from './ledger/types'
import { settledStateFor } from './watchdog/watchdog-facts'

/**
 * What an exiting daemon PTY reports that the ledger cares about. A structural subset of the
 * provider's exit payload, so the observer can be handed to the provider directly and tested
 * without one.
 */
export type RunExitFacts = {
  /** The daemon session that exited; runs are matched on the pty id they recorded. */
  id: string
  /** The provider's exit status. Only meaningful once the cause says it is the agent's own; see `runStateForExit`. */
  code: number
  incarnationId?: string
  /** Why the process ended — the evidence the ledger closes a run on. Absent from older daemons. */
  cause?: TerminalExitCause
}

/** Where exit events come from: the local PTY provider in production, a hand-driven list in tests. */
export type RunExitListener = (exit: RunExitFacts) => void
export type RunExitSource = { onExit(listener: RunExitListener): () => void }

/** The state a clean exit takes: 0 finished the work, anything else failed it. */
export function terminalStateForExitCode(code: number): Extract<RunState, 'finished' | 'failed'> {
  return code === 0 ? 'finished' : 'failed'
}

/**
 * What one exit event proves about the run behind it, or null when it proves nothing and the run
 * must stay in flight. `terminalStateForExitCode` is only reached from here, i.e. only when a cause
 * established that the exit status means what it says.
 *
 * The classification, and why it is not made on the exit code:
 * - `operator_close` — the user closed, stopped or deleted the terminal in Orca. The work ended
 *   because the user ended it, so the run is `finished` whatever status the teardown synthesized.
 * - `exited` — the process ended on its own and the host vouched for its status, so that status is
 *   the agent's own answer: 0 finished, anything else failed.
 * - `signaled` — the host saw a signal, which means the agent did not choose to stop. This is the
 *   shape of `local_pty_kill_all` during an automatic update (measured every ~1.3 days), and writing
 *   those runs terminal is precisely what made them unrecoverable — the opposite of what recovery is
 *   for. Left in flight: the next boot judges liveness and brings the session back.
 * - `unknown` — all three reasons prove nothing. `stop_unverified` may still be running,
 *   `host_status_unavailable` hides the status, and `cause_unreported` (older daemons) reports a zero
 *   that cannot be told apart from a signal. Left in flight, like `signaled`.
 * - no cause at all — a daemon older than cause reporting: same evidence as `cause_unreported`.
 *
 * The cost is asymmetric and taken deliberately: a run wrongly left open costs one recovery attempt
 * at the next boot, which the liveness probe then settles (it resumes a dead session or hands a
 * missing cwd to a person). A run wrongly closed is a session the user asked to keep, silently lost
 * for good.
 */
export function runStateForExit(
  exit: Pick<RunExitFacts, 'cause'>
): Extract<RunState, 'finished' | 'failed'> | null {
  const cause = exit.cause
  if (cause === undefined) {
    return null
  }
  switch (cause.kind) {
    case 'operator_close':
      return 'finished'
    case 'exited':
      // The cause's own status, not the payload's: it is the one the host vouched for.
      return terminalStateForExitCode(cause.exitCode)
    case 'signaled':
    case 'unknown':
      return null
  }
}

/**
 * Write the terminal state for every in-flight run the exiting PTY held.
 *
 * The ledger otherwise has no way to end a run: `finishRun` is only ever reached from a recovery
 * that gave up, so a run whose agent exited stayed in flight for ever and every later boot reopened
 * it. This is the missing end of the lifecycle, driven by the one authority that knows the process
 * is gone — but only for exits that prove the agent itself stopped (`runStateForExit`).
 *
 * Boundaries, in order:
 * - An exit that proves nothing (signaled, unknown, or no cause) closes nothing: every run of that
 *   PTY stays in flight for the next boot to judge. See `runStateForExit` for why that is the safe
 *   side of the trade rather than an omission.
 * - A PTY no run recorded is ignored: most sessions are shells, and they are not runs at all.
 * - A run in `recovering` is left alone: its old PTY's exit can arrive after the recovery already
 *   claimed it, and closing it there would kill the run the recovery is bringing back.
 * - A run that is already terminal cannot match: `listOpenRuns` only returns in-flight runs, so a
 *   repeated exit for the same PTY finds nothing the second time and changes nothing.
 *
 * Returns the ids of the runs it closed. Reading the runs and writing their end happen in one
 * synchronous step, so two exits for the same PTY cannot both see the run as in flight.
 */
export function closeRunsForExitedPty(
  store: LedgerStore,
  exit: RunExitFacts,
  now: number = Date.now()
): string[] {
  if (exit.id === '') {
    return []
  }
  const state = runStateForExit(exit)
  if (state === null) {
    return []
  }
  const closed: string[] = []
  for (const run of store.listOpenRuns()) {
    if (run.ptyId !== exit.id || run.state === 'recovering') {
      continue
    }
    try {
      // A run a watchdog ended settles `failed` whatever its exit code says (C-M4-22): the exit that
      // follows a kill looks exactly like the agent's own clean end otherwise.
      const settled = settledStateFor(store, run, state)
      store.finishRun(run.id, settled, now, {
        kind: settled,
        payload: JSON.stringify({
          source: 'pty-exit',
          ptyId: exit.id,
          code: exit.code,
          incarnationId: exit.incarnationId,
          cause: exit.cause
        }),
        at: now
      })
      closed.push(run.id)
    } catch (error) {
      // One unwritable run must not stop the others from being closed.
      console.error(`[steward] could not close run ${run.id} after its terminal exited:`, error)
    }
  }
  return closed
}

/**
 * The trigger that wakes the router for one ended run.
 *
 * The id names the exact fact the trigger carries — the session the exit happened on and how the
 * process ended — so a redelivered exit deduplicates against itself while the same run ending
 * differently is a new question. The session comes from the run, not from a parameter: an id a
 * caller invents is an id that can drift between two deliveries of the same exit, and the claim it
 * writes is permanent. `cause:unreported` covers daemons older than cause reporting.
 */
export function buildRunEndedTrigger(
  run: Pick<StewardRun, 'id' | 'ptyId'> & { projectId: string },
  exit: RunExitFacts
): RouterTrigger {
  const cause = exit.cause
  return {
    kind: 'run-ended',
    id: ['run', run.id, run.ptyId, causeSuffix(cause)].join(':'),
    // Required, not defaulted: a trigger with no project is judged against an empty project, and
    // its claim id is then permanently spent on that judgement — the run could never be settled.
    projectId: run.projectId,
    runId: run.id,
    cause: cause?.kind ?? null,
    exitCode: cause?.kind === 'exited' ? cause.exitCode : null
  }
}

/** The tail of the trigger id: what ended the process, as the one fact the dedupe keys on. */
function causeSuffix(cause: RunExitFacts['cause']): string {
  if (cause === undefined) {
    return 'cause:unreported'
  }
  return cause.kind === 'exited' ? `exit:${String(cause.exitCode)}` : `cause:${cause.kind}`
}

/** The router's handle on exits, installed at boot; null until the router exists. */
let runExitNotifier: ((run: StewardRunSummary, exit: RunExitFacts) => void) | null = null

/** Install (or clear) the subscriber that turns one exit into a router trigger. */
export function setRunExitNotifier(
  fn: ((run: StewardRunSummary, exit: RunExitFacts) => void) | null
): void {
  runExitNotifier = fn
}

/**
 * Wake the router for every open run the exiting session held, before anything is closed.
 *
 * `signaled`/`unknown` exits notify too: the run staying open is exactly what the router has to be
 * told about, since no later event will arrive to say it. A pty no run recorded is a plain shell and
 * tells the router nothing. One call per run, not per session: a session can hold more than one
 * in-flight run, and `closeRunsForExitedPty` ends all of them — a run closed without a notification
 * is a run nobody ever judges.
 *
 * The order is load-bearing: the notification goes out while the run is still open, and the close
 * happens after it. Whoever answers the trigger reads the ledger itself (the runner defers each
 * submission by at least a microtask), and must see the run *ended* — an exit judged against a run
 * that is still `running` reaches `wait`, and its claim is spent for good.
 *
 * A notifier that is missing — no router wired yet, or one already disposed — closes the runs
 * without telling anyone, and a notifier that throws loses that one run's judgement the same way.
 * The close still happens, deliberately: a proven-dead run left `running` would be restarted by the
 * next boot, and the process fact is the thing the ledger must not get wrong. The loss is loud, not
 * silent — the run id is in the log — and the reconciliation of runs that ended unjudged belongs to
 * the boot-time sweep, not to the exit fan-out.
 *
 * Who depends on the `onlyOpen` filter: the re-ask in `watchdog/stop-and-settle.ts`. A run it settles
 * is already terminal when its exit arrives, so this filter is what stops that exit from waking a
 * second judgement beside the re-ask. The router dedupes `run-ended` by trigger id and the two ids
 * differ (the exit carries the provider's cause, the re-ask `watchdog-terminated`), so nothing else
 * holds the run to one judgement. Drop the filter and a killed run is asked twice; what the second
 * judgement then does depends on the snapshot it reads (`retryWanted` in `router/rules.ts` can queue a
 * retry only while `reportOf` is still null), which is why this note stops at "asked twice". Pinned by
 * the case that settles first and then notifies, in `watchdog/stop-and-settle-reask.test.ts` — that
 * case proves the notification does not happen, not anything about what a second judgement would cost.
 *
 * The filter does not cover the opposite order: an exit that arrives first and proves nothing leaves
 * the run open, is notified here, and still earns the re-ask at settlement — two claims for one
 * ending, registered as boundary ① in M5 §4.11 and characterized by its own case in that same file.
 */
function notifyRunExit(ledger: LedgerStore, exit: RunExitFacts): void {
  if (runExitNotifier === null || exit.id === '') {
    return
  }
  const held = ledger
    .listRuns({ onlyOpen: true })
    .filter((run) => run.ptyId === exit.id && run.state !== 'recovering')
  for (const run of held) {
    try {
      runExitNotifier(run, exit)
    } catch (error) {
      // The provider's exit fan-out must finish whatever the router does with the news.
      console.error(
        `[steward] run exit notifier failed for run ${run.id}; it is closed unjudged:`,
        error
      )
    }
  }
}

/**
 * Close the ledger for one exit event. Never throws: this runs inside the provider's exit fan-out,
 * where a ledger failure must not affect the renderer's own exit handling.
 */
export function observeRunExit(exit: RunExitFacts): void {
  try {
    const ledger = getLedger()
    if (!ledger) {
      // No ledger this run: nothing was recorded, so nothing needs an end.
      return
    }
    notifyRunExit(ledger, exit)
    const state = runStateForExit(exit)
    if (state === null) {
      // The exit proves nothing about the agent, so nothing is closed and nothing is logged as if it
      // had been: the run stays open for the next boot's liveness probe.
      return
    }
    const closed = closeRunsForExitedPty(ledger, exit)
    if (closed.length > 0) {
      console.info(
        `[steward] closed ${String(closed.length)} run(s) as ${writtenStatesOf(ledger, closed)} after pty ${exit.id} exited with code ${String(exit.code)} (${exit.cause?.kind ?? 'no cause'})`
      )
      emitStewardChanged('run')
    }
  } catch (error) {
    console.error('[steward] failed to close runs for an exited terminal:', error)
  }
}

/**
 * What the ledger now says for the runs just closed, which is not always what the exit implied: a run
 * a watchdog ended is settled `failed` whatever its status read (`settledStateFor`, C-M4-22). A mixed
 * batch is named as one, because a log line that guesses is worse than a log line that says nothing.
 */
function writtenStatesOf(store: LedgerStore, runIds: readonly string[]): string {
  const tally = new Map<string, number>()
  for (const id of runIds) {
    const written = store.getRun(id)?.state ?? 'no-row'
    tally.set(written, (tally.get(written) ?? 0) + 1)
  }
  return [...tally.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : 1))
    .map(([state, count]) => (count === 1 ? state : `${state} x${String(count)}`))
    .join(', ')
}

/** Subscribe the ledger to a source of PTY exits; returns the unsubscribe. */
export function observeRunExits(source: RunExitSource | null | undefined): () => void {
  if (!source) {
    return () => {}
  }
  try {
    return source.onExit(observeRunExit)
  } catch (error) {
    console.error('[steward] could not subscribe to terminal exits:', error)
    return () => {}
  }
}

/** The active subscription, so a re-subscribe replaces it instead of stacking a second one. */
let stopListening: (() => void) | null = null
/** Set once: watches for provider replacement, independent of how many times we are started. */
let stopWatchingReplacement: (() => void) | null = null

/**
 * Start the process-wide observer against the local PTY provider, and keep it attached across
 * provider replacement.
 *
 * A daemon restart installs a new provider object and disposes the old one's subscriptions; without
 * re-subscribing, every exit after that restart would go unobserved and those runs would stay open
 * for ever — the P0 this observer exists to fix, reintroduced at the first `local_pty_kill_all`. So
 * the observer follows `onLocalPtyProviderReplaced` and binds to whatever provider is installed at
 * that moment. Binding always unsubscribes the previous subscription first, so a second start (or a
 * chain of restarts) leaves exactly one live subscription and cannot write an event twice.
 *
 * Imports are lazy: the provider graph (daemon, Electron) has no business in a unit test of the
 * ledger, and boot must stay free of it. Failure is logged and swallowed — a host without a provider
 * still records launches; it just cannot close them at exit, which is no worse than the behaviour
 * before this observer existed.
 */
export async function startRunLifecycleObserver(): Promise<void> {
  try {
    const registry = await import('../ipc/pty/provider/registry')
    const { onLocalPtyProviderReplaced } =
      await import('../ipc/pty/provider/local-provider-rebound')
    stopWatchingReplacement ??= onLocalPtyProviderReplaced(() => bindToInstalledProvider(registry))
    bindToInstalledProvider(registry)
  } catch (error) {
    console.error(
      '[steward] terminal exit observer not started; runs will stay open after their agent exits:',
      error
    )
  }
}

/** Point the ledger at the provider installed right now, replacing the previous subscription. */
function bindToInstalledProvider(registry: { getLocalPtyProvider(): RunExitSource | null }): void {
  stopListening?.()
  stopListening = null
  try {
    stopListening = observeRunExits(registry.getLocalPtyProvider())
  } catch (error) {
    // A provider that cannot even be read is a provider with nothing to subscribe to.
    console.error('[steward] could not read the local PTY provider:', error)
  }
}

/** Test-only: whether a router handle is currently installed, so a failed wiring can be proven clean. */
export function hasRunExitNotifierForTests(): boolean {
  return runExitNotifier !== null
}

/** Test-only: forget that the observer started, so a test can start it again. */
export function resetRunLifecycleObserverForTests(): void {
  stopListening?.()
  stopListening = null
  stopWatchingReplacement?.()
  stopWatchingReplacement = null
}
