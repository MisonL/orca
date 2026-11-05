import { setLedger } from './ledger/ledger-singleton'
import { defaultLedgerPath, openLedger, type LedgerStore } from './ledger/store'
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

/** Set once per process; a second call must not re-run recovery over the same ledger. */
let bootPromise: Promise<void> | null = null

/**
 * Open the steward ledger and recover the runs it still holds open. Runs once per process: the
 * ledger is a process-wide singleton and recovering twice would race the first attempt.
 *
 * Never throws: the ledger is an addition to startup, so an unusable ledger or a failed recovery
 * must leave the app launching normally, without one.
 */
export function bootStewardLedger(options: StewardBootOptions = {}): Promise<void> {
  if (bootPromise === null) {
    bootPromise = runBoot(options).catch((error) => {
      report('ledger boot failed; startup continues without it', error)
    })
  }
  return bootPromise
}

/** Test-only: forget that boot ran, so the next call runs it again. */
export function resetStewardBootForTests(): void {
  bootPromise = null
}

async function runBoot(options: StewardBootOptions): Promise<void> {
  let store: LedgerStore
  try {
    store = openLedger(options.ledgerPath ?? defaultLedgerPath())
  } catch (error) {
    // No ledger this run: launches record nothing (getLedger warns once) and nothing is recovered.
    report('ledger unavailable; no launch will be recorded and nothing is recovered', error)
    return
  }
  // Installed before any recovery work, so a recovery failure does not also stop launch recording.
  setLedger(store)
  try {
    await recoverOpenRuns(store, options)
  } catch (error) {
    report('recovery failed; launches keep recording', error)
  }
}

/**
 * The boot decision, in order: ask the daemon what is actually alive, put runs stranded in
 * `recovering` back where a claim can reach them, then recover everything that is not proven live.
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
    // live session would put two processes on it. Restore nothing this boot; say so in the ledger.
    deferRecovery(store, runs)
    return
  }

  reconcileStuckRecovering(store, runs, inventory.ids)
  const recoverable = runs.filter((run) => !isProvenLive(run, inventory.ids))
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
  return applyRecovery(store, planRecovery(runs), spawn)
}

async function defaultSpawn(): Promise<RecoverySpawn> {
  const { createDesktopRecoverySpawn } = await import('./recovery/desktop-recovery-spawn')
  return createDesktopRecoverySpawn()
}

/**
 * `ptyId` is only proof of life; an empty one means the ledger cannot say. An unknown pty is
 * recovered: it is the pre-v4 shape, and refusing every such run would strand real work.
 */
function isProvenLive(run: StewardRun, liveIds: ReadonlySet<string>): boolean {
  return run.ptyId !== '' && liveIds.has(run.ptyId)
}

/**
 * A run left in `recovering` by a crash keeps a claim from ever landing on it again (a claim only
 * takes `launching`/`running`), so it would never be recovered. Put those back in the queue, but
 * only those whose process is proven gone: an alive one still belongs to whoever is running it.
 */
function reconcileStuckRecovering(
  store: LedgerStore,
  runs: readonly StewardRun[],
  liveIds: ReadonlySet<string>
): void {
  for (const run of runs) {
    if (run.state !== 'recovering' || isProvenLive(run, liveIds)) {
      continue
    }
    try {
      store.setRunState(run.id, 'launching')
      console.info(`[steward] run ${run.id} was left recovering; returned to launching`)
    } catch (error) {
      report(`could not return run ${run.id} to launching`, error)
    }
  }
}

/** Write down what would have been recovered, so a skipped boot is visible in the ledger. */
function deferRecovery(store: LedgerStore, runs: readonly StewardRun[]): void {
  const actions = planRecovery(runs)
  console.warn(
    `[steward] daemon session inventory is incomplete; no run was recovered this boot: ${actions
      .map((action) => `${action.runId}(${action.kind})`)
      .join(', ')}`
  )
  for (const action of actions) {
    try {
      store.appendEvent({
        runId: action.runId,
        kind: 'recovery',
        payload: JSON.stringify({
          reason: 'probe-inventory-incomplete',
          planned: action.kind
        }),
        at: Date.now()
      })
    } catch (error) {
      report(`could not record the skipped recovery of run ${action.runId}`, error)
    }
  }
}

function report(message: string, error: unknown): void {
  console.error(`[steward] ${message}:`, error)
}
