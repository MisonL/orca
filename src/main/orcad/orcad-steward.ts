/**
 * The steward's entry point inside orcad (M4 design §6.2): open the ledger, then hand it to the lease
 * life in `orcad-steward-lease-life.ts` — take the lease, recover, wire the router, publish the six
 * RPC answers, and keep watching once it loses them (Ruling 2).
 *
 * This is a function of the facts it is handed, not of `main-process-state`, so it can be driven by
 * orcad startup and by a test with a temporary ledger and a fake runtime. Every step degrades the
 * same way the desktop's startup does — the steward is an addition, never a prerequisite:
 *
 * | step             | failure →                                         |
 * | ---------------- | ------------------------------------------------- |
 * | boot the ledger  | no ledger; nothing recorded, nothing answered     |
 * | lease, router    | `viewer` (reads answer, writes refuse), retrying  |
 * | ledger declined  | `unavailable`; RPC answers `steward_unavailable`  |
 */
import SyncDatabase from '../sqlite/sync-database'
import { openStewardLedger } from '../steward/boot'
import { getLedger } from '../steward/ledger/ledger-singleton'
import { ledgerDatabasePathOf } from '../steward/ledger/serialized-writer'
import type { LedgerStore } from '../steward/ledger/store'
import { readLease } from '../steward/lease/steward-lease'
import type { StopRuntime } from '../steward/router/router-runtime'
import { folderLookupOf, type FolderWorkspaceRow } from '../steward/router/project-directory'
import type { StewardDispatchRuntime } from '../steward/dispatch/dispatch-task'
import type { StewardSettings } from '../../shared/steward-settings-types'
import {
  hostOverLedger,
  type StewardHost,
  type StewardOrcadHostInput
} from './orcad-steward-lease-life'

export type {
  StewardHost,
  StewardHostMode,
  StewardOrcadHostInput
} from './orcad-steward-lease-life'

/**
 * Boot, then the lease life. Never throws: every failure is a mode (`viewer`/`unavailable`) and a log
 * line, because orcad must keep serving terminals whatever the steward does.
 */
export async function startStewardInOrcad(input: StewardOrcadHostInput): Promise<StewardHost> {
  await input.providerReady.catch(() => {})
  try {
    if (input.bootLedger !== undefined) {
      if (input.ledgerPath === undefined) {
        throw new Error('a test boot ledger needs a ledgerPath')
      }
      await input.bootLedger(input.ledgerPath)
    } else {
      await openStewardLedger({
        ...input.boot,
        ...(input.ledgerPath === undefined ? {} : { ledgerPath: input.ledgerPath })
      })
    }
  } catch (error) {
    console.error('[steward] orcad: ledger boot failed; the steward is unavailable here:', error)
    return unavailableHost()
  }
  const store = getLedger()
  if (store === null) {
    // Boot declined the ledger (a migration in flight, or one that has not drained): reads cannot be
    // answered from a file this process is not allowed to open, so the honest mode is unavailable.
    console.warn('[steward] orcad: no ledger this boot; steward RPC answers steward_unavailable')
    return unavailableHost()
  }
  return hostOverLedger(store, input)
}

function unavailableHost(): StewardHost {
  return { mode: 'unavailable', fencing: null, stop: () => {} }
}

/** The lease row as of now, for a host that wants to say who runs the steward (diagnostics). */
export function currentStewardLease(store: LedgerStore): ReturnType<typeof readLease> {
  const path = ledgerDatabasePathOf(store)
  if (path === undefined) {
    return null
  }
  const db = new SyncDatabase(path)
  try {
    return readLease(db)
  } finally {
    db.close()
  }
}

/**
 * Whether the steward is running work right now (M4 §6.2: a ledger with an open run is "busy", like an
 * enabled automation). A ledger that is closed or unreadable answers false: the idle exit must not be
 * blocked by a steward that cannot say.
 */
export function stewardHasOpenRuns(read: () => LedgerStore | null = getLedger): boolean {
  let store: LedgerStore | null
  try {
    store = read()
  } catch {
    return false
  }
  if (store === null) {
    return false
  }
  try {
    return store.listOpenRuns().length > 0
  } catch {
    return false
  }
}

/** The process-wide ledger, for a host that asks the steward a question after startup. */
export function stewardLedgerNow(): LedgerStore | null {
  return getLedger()
}

/**
 * The orcad host's one steward handle. orcad never stops orcad; the process exiting is what releases
 * the lease and the timers, exactly as the desktop's router boot is torn down by process exit.
 */
let orcadHost: StewardHost | null = null

export function stopStewardHostForOrcad(): void {
  const host = orcadHost
  orcadHost = null
  host?.stop()
}

/**
 * Once per orcad startup: boot the ledger, take the lease, wire the router and publish the answers,
 * registering the stop as cleanup. A failure leaves the host running without a steward — orcad's
 * terminals never depend on it — and every failure path already logs its own reason.
 */
export function startStewardHostForOrcad(
  runtime: () => StewardDispatchRuntime & StopRuntime,
  providerReady: Promise<unknown>,
  profile?: {
    getSettings(): StewardSettings
    getFolderWorkspaces?(): readonly FolderWorkspaceRow[]
  }
): void {
  void startStewardInOrcad({
    runtime,
    providerReady,
    ...(profile === undefined ? {} : { settings: profile }),
    // M4 §7: the daemon reads the same profile as the window, so a folder project either host could
    // place is placed by both; a profile without folder rows keeps the conservative refusal.
    ...(profile?.getFolderWorkspaces === undefined
      ? {}
      : {
          folderPathOf: folderLookupOf(() => profile.getFolderWorkspaces?.() ?? [])
        }),
    onLeaseLost: (reason) => console.warn(`[steward] orcad router stopped judging: ${reason}`)
  }).then(
    (started) => {
      orcadHost = started
    },
    (error: unknown) => {
      console.error('[steward] orcad: steward startup failed; terminals continue:', error)
    }
  )
}
