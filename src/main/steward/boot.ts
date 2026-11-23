import { setLedger } from './ledger/ledger-singleton'
import { isMigrationInFlight } from './ledger/ledger-transition'
import { openLedgerTransitioning, type TransitioningLedger } from './ledger/ledger-transition'
import { runLedgerMigration } from './ledger/run-migration'
import { defaultLedgerPath, type LedgerStore } from './ledger/store'
import { emitStewardChanged } from './ledger/change-notifier'
import type { StewardRun } from './ledger/types'
import { applyRecovery, type RecoveryOutcome, type RecoverySpawn } from './recovery/apply-recovery'
import { planRecovery } from './recovery/plan-recovery'

/**
 * Which daemon sessions exist right now. `complete: false` means the answer is not trustworthy —
 * one generation could not be listed — so a run missing from `ids` may still be alive.
 */
export type LivePtyProbe = () => Promise<{ ids: ReadonlySet<string>; complete: boolean }>

/** The recovery half of boot, injectable so a test can observe the runs handed to it. */
export type RecoveryStep = (
  store: LedgerStore,
  runs: readonly StewardRun[]
) => Promise<RecoveryOutcome[]>

export type StewardBootOptions = {
  ledgerPath?: string
  recover?: RecoveryStep
  spawn?: RecoverySpawn
  probeLive?: LivePtyProbe
  /**
   * Whether this host can create a terminal at all. Defaults to the desktop sink's own answer (a
   * window has to own the recovered tab), which a headless serve host answers with `false`.
   */
  canSpawn?: () => Promise<boolean>
}

/**
 * Open the ledger the way an upgrade-safe boot must (M4 design §6.3, C-M4-19).
 *
 * The old behaviour — open, and let the open migrate — is exactly the stranding the transition mode
 * exists to prevent: a `verify` that started before this build may still open the file after its
 * command ends, and migrating under it loses that write with no record. So boot opens **without**
 *  migrating, asks the shared migration step whether the file has drained, and only then hands out a
 * store:
 *
 *   - already at this version: a store, and the process continues normally;
 *   - older and drained: migrate now (the daemon is the owner and nothing is in flight), then open;
 *   - older and not drained: **no store at all**. The caller loses launch recording and recovery for
 *     this run, which is the honest cost of not interrupting a running task — and the next boot, or
 *     `orca steward migrate`, finishes the upgrade once it drains.
 *
 * Returns null when the ledger is transitioning; throws when it is unreadable.
 */
function openLedgerForBoot(ledgerPath: string): LedgerStore | null {
  // A migration started (by `orca steward migrate`, or by an attempt that crashed) owns the barrier:
  // this boot does not open the file at all until it finishes, so two whole processes never race the
  // same upgrade.
  if (isMigrationInFlight(ledgerPath)) {
    console.warn('[steward] a ledger migration is in progress; this boot waits for the next one')
    return null
  }
  const transitioning: TransitioningLedger = openLedgerTransitioning(ledgerPath)
  if ('store' in transitioning) {
    return transitioning.store
  }
  const outcome = runLedgerMigration(ledgerPath)
  if (outcome.kind === 'not-drained' || outcome.kind === 'too-new') {
    console.warn(
      `[steward] the ledger is at v${String(transitioning.version)} and stays there for now ` +
        `(${outcome.kind === 'not-drained' ? outcome.reason : 'it belongs to a newer build'}); ` +
        'launch recording and recovery wait for the upgrade'
    )
    return null
  }
  const after = openLedgerTransitioning(ledgerPath)
  return 'store' in after ? after.store : null
}

/** Open runs once per process; recovery attempts never overlap, but each ownership may ask again. */
let openPromise: Promise<LedgerStore | null> | null = null
let recoveryInFlight: Promise<void> | null = null

/**
 * Open the steward ledger and install it as the process singleton. Runs once per process.
 *
 * Recovery is deliberately **not** here (M4 §6.1 item 5, the third round's Ruling 3): only the host
 * that holds the router lease may recover runs — recovery spawns terminals and decides liveness, and
 * a viewer running it beside the owner would judge the same runs twice at every simultaneous boot.
 * A host takes its lease first and then calls `recoverStewardRuns`.
 *
 * Never throws: the ledger is an addition to startup, so an unusable ledger must leave the app
 * launching normally, without one. `null` is "no ledger this run" (transitioning, not drained, or
 * unreadable).
 */
export function openStewardLedger(options: StewardBootOptions = {}): Promise<LedgerStore | null> {
  if (openPromise === null) {
    openPromise = runOpen(options).catch((error) => {
      report('ledger unavailable; no launch will be recorded and nothing is recovered', error)
      return null
    })
  }
  return openPromise
}

/**
 * Recover the runs the ledger still holds open. Attempts never overlap — two at once would race
 * the first — but a call after a finished one runs again: the plan is a state machine over the
 * open runs, so each new lease ownership gets a fresh look. That is what lets a takeover whose
 * first attempt found the provider down recover once the provider answers again.
 *
 * Never throws: a failed recovery leaves the app (and launch recording) running without it.
 */
export function recoverStewardRuns(
  store: LedgerStore,
  options: StewardBootOptions = {}
): Promise<void> {
  const inFlight = recoveryInFlight
  if (inFlight !== null) {
    return inFlight
  }
  const running = recoverOpenRuns(store, options).catch((error) => {
    report('recovery failed; launches keep recording', error)
  })
  recoveryInFlight = running
  running.finally(() => {
    if (recoveryInFlight === running) {
      recoveryInFlight = null
    }
  })
  return running
}

/**
 * Open and recover in one step, for a host that is the ledger's only possible owner by construction
 * (an in-process test ledger, a one-shot tool). A host that competes for the lease must not use
 * this — it would recover before it knows whether it may (Ruling 3's gate).
 */
export async function bootStewardLedger(options: StewardBootOptions = {}): Promise<void> {
  const store = await openStewardLedger(options)
  if (store !== null) {
    await recoverStewardRuns(store, options)
  }
}

/** Test-only: forget that boot ran, so the next calls run it again. */
export function resetStewardBootForTests(): void {
  openPromise = null
  recoveryInFlight = null
}

async function runOpen(options: StewardBootOptions): Promise<LedgerStore | null> {
  const ledgerPath = options.ledgerPath ?? defaultLedgerPath()
  const opened = openLedgerForBoot(ledgerPath)
  if (opened === null) {
    return null
  }
  // Installed before any recovery work, so a recovery failure does not also stop launch recording.
  setLedger(opened)
  return opened
}

/**
 * The boot decision, in order: ask the daemon what is actually alive, then judge every open run by
 * one rule — act only on a proven death.
 *
 * | state                  | evidence        | action                                             |
 * | ---------------------- | --------------- | -------------------------------------------------- |
 * | any                    | proven live     | skip: a process holds this session right now        |
 * | any                    | proven dead     | reconcile a `recovering` run, then recover          |
 * | any                    | unknown         | no spawn; hand it to a person as `liveness-unknown`  |
 */
async function recoverOpenRuns(store: LedgerStore, options: StewardBootOptions): Promise<void> {
  const runs = store.listOpenRuns()
  if (runs.length === 0) {
    // Nothing to judge: the step still runs (once) so callers see one boot, not none.
    await recoverStep(store, [], options)
    return
  }

  if (!(await canRecover(options))) {
    // A host that cannot create a terminal (headless serve) leaves the runs exactly as they are:
    // running the plan there could only fail, and every failure would close a run for good.
    console.warn(
      `[steward] this host has no terminal to recover into; leaving ${runs.length} run(s) untouched`
    )
    return
  }

  const inventory = await probeInventory(options)
  if (!inventory.complete) {
    // Conservative: an unproven inventory cannot tell a dead run from a live one, and spawning on a
    // live session would put two processes on it. One line per boot, not one per run: the runs
    // themselves are deliberately left exactly as they were.
    console.warn(
      `[steward] daemon session inventory is incomplete; none of the ${runs.length} open run(s) is recovered this boot`
    )
    return
  }

  const recoverable: StewardRun[] = []
  for (const run of runs) {
    const evidence = livenessOf(run, inventory.ids)
    if (evidence === 'proven-live') {
      // Something holds this session. Spawning would put a second process on it; Orca's own pane
      // restore is what brings a live pane back.
      continue
    }
    if (evidence === 'proven-dead') {
      if (run.state === 'recovering') {
        // A claim only takes launching/running, so a run left mid-recovery by a crash is
        // unreachable until it goes back to launching.
        returnToLaunching(store, run)
      }
      recoverable.push(run)
      continue
    }
    // No recorded session at all: nothing was proven, so nothing is spawned, in any state. A person
    // decides. (Even a `launching` run: an empty pty id is as likely to be a launch nobody recorded
    // as it is a launch that died, and only one of those two answers is safe to guess.)
    declineUnknownLiveness(store, run)
  }
  if (recoverable.length === 0) {
    return
  }
  const outcomes = await recoverStep(store, recoverable, options)
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      console.warn(`[steward] run ${outcome.runId}: ${outcome.detail}`)
    }
  }
}

/**
 * Whether recovering here can end in a running process. An injected spawn defines its own sink;
 * the default one needs a window to own the recovered tab.
 */
async function canRecover(options: StewardBootOptions): Promise<boolean> {
  if (options.canSpawn) {
    return options.canSpawn()
  }
  // An injected recovery step or spawn brings its own sink, so only the default desktop sink needs
  // this host to have a window.
  if (options.recover || options.spawn) {
    return true
  }
  try {
    const { canCreateRecoveryTerminal } = await import('./recovery/desktop-recovery-spawn')
    return canCreateRecoveryTerminal()
  } catch (error) {
    report('could not tell whether this host can create a terminal', error)
    return false
  }
}

async function probeInventory(
  options: StewardBootOptions
): Promise<{ ids: ReadonlySet<string>; complete: boolean }> {
  try {
    if (options.probeLive) {
      return await options.probeLive()
    }
    // Imported lazily: the daemon and Electron graph stays out of every non-booting import of this module.
    const { listLivePtyIds } = await import('../ipc/pty/pty-liveness')
    return await listLivePtyIds()
  } catch (error) {
    report('could not read the daemon session inventory; not recovering anything', error)
    return { ids: new Set(), complete: false }
  }
}

async function recoverStep(
  store: LedgerStore,
  runs: readonly StewardRun[],
  options: StewardBootOptions
): Promise<RecoveryOutcome[]> {
  if (options.recover) {
    return options.recover(store, runs)
  }
  if (runs.length === 0) {
    return []
  }
  const spawn = options.spawn ?? (await defaultSpawn())
  // No level is passed in: recovery replays the recorded recipe as recorded and records what it
  // replayed. See `RecoveryAction` for why the level is not decided here.
  return applyRecovery(store, planRecovery(runs), spawn)
}

async function defaultSpawn(): Promise<RecoverySpawn> {
  const { createDesktopRecoverySpawn } = await import('./recovery/desktop-recovery-spawn')
  return createDesktopRecoverySpawn()
}

/** What the daemon listing says about one run's process. Only `proven-dead` ever authorizes a spawn. */
type Liveness = 'proven-live' | 'proven-dead' | 'liveness-unknown'

/**
 * The ledger's own evidence about a run's process. A recorded session that the daemon still lists is
 * live; one it no longer lists is dead; no recorded session at all is neither, and must never be
 * read as "dead enough to replace".
 */
function livenessOf(run: StewardRun, liveIds: ReadonlySet<string>): Liveness {
  if (run.ptyId === '') {
    return 'liveness-unknown'
  }
  return liveIds.has(run.ptyId) ? 'proven-live' : 'proven-dead'
}

/**
 * A run left in `recovering` by a crash keeps a claim from ever landing on it again (a claim only
 * takes `launching`/`running`), so it could never be recovered. Only a proven death gets here: a
 * live session still belongs to whoever is running it.
 */
function returnToLaunching(store: LedgerStore, run: StewardRun): void {
  try {
    store.setRunState(run.id, 'launching')
    console.info(`[steward] run ${run.id} was left recovering; returned to launching`)
  } catch (error) {
    report(`could not return run ${run.id} to launching`, error)
  }
}

/**
 * A run with no recorded session cannot be judged: it may be dead, or it may be alive in a daemon
 * that predates the column. Spawning would risk a second process on the same session, so the run is
 * closed for a person instead of being guessed at. Needs-human is terminal and visible, which is the
 * point: an open run that nothing will ever pick up is worse than one that says it needs a look.
 */
function declineUnknownLiveness(store: LedgerStore, run: StewardRun): void {
  console.warn(
    `[steward] run ${run.id} (${run.state}) has no recorded session; not recovered, waiting for a person`
  )
  try {
    store.finishRun(run.id, 'needs-human', undefined, {
      kind: 'failed',
      payload: JSON.stringify({ reason: 'liveness-unknown', state: run.state }),
      at: Date.now()
    })
    emitStewardChanged('run')
  } catch (error) {
    report(`could not hand run ${run.id} to a person`, error)
  }
}

function report(message: string, error: unknown): void {
  console.error(`[steward] ${message}:`, error)
}
