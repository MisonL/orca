/**
 * `orca steward migrate` — the headless entrance to the v9 upgrade (M4 design §6.3, C-M4-19).
 *
 * The upgrade is deliberately not automatic: while a `verify` started before the new build may still
 * be running, migrating the file underneath it strands that write. So the rule is "migrate when the
 * file has drained", and a daemon-only user (who never opens the desktop) needs a way to make that
 * happen. That is this command, and it is the same three steps whichever caller runs it:
 *
 *   1. read the file's shape (a v9 file is already done; a newer one is refused);
 *   2. read the drain point (nothing in flight, nothing waiting to be judged);
 *   3. raise the marker, migrate inside one transaction, record `migration-done`, lower the marker.
 *
 * The marker is raised **before** the transaction and cleared only after it succeeded, so an old
 * verifier's late write finds it and reports `evidence: missing` instead of writing into a
 * half-migrated file. A crash leaves the marker behind — that is the intended state, and the next run
 * re-checks from scratch rather than assuming the file is fine.
 */
import { existsSync } from 'node:fs'
import type { HandlerContext } from '../dispatch'
import SyncDatabase from '../../main/sqlite/sync-database'
import {
  clearTransitionMarker,
  raiseTransitionMarker,
  readDrainReport
} from '../../main/steward/ledger/ledger-transition'
import { openLedgerDatabase } from '../../main/steward/ledger/open-ledger'
import { LEDGER_SCHEMA_VERSION } from '../../main/steward/ledger/schema'
import { ledgerStoreOn } from '../../main/steward/ledger/store'
import { stewardLedgerPath } from './steward'

export type MigrateResult =
  | { kind: 'steady'; version: number }
  | { kind: 'too-new'; version: number }
  | { kind: 'missing' }
  | { kind: 'drained-false'; reason: string }
  | { kind: 'migrated'; from: number; to: number }

/**
 * Bring the ledger to this build's version if — and only if — that is safe right now. Pure of
 * printing and of process exit, so the daemon's boot check can call the same function.
 */
export function migrateLedgerNow(ledgerPath: string, now: number = Date.now()): MigrateResult {
  if (!existsSync(ledgerPath)) {
    return { kind: 'missing' }
  }
  const version = readUserVersion(ledgerPath)
  if (version === LEDGER_SCHEMA_VERSION) {
    return { kind: 'steady', version }
  }
  if (version > LEDGER_SCHEMA_VERSION) {
    // A file from a newer build: this one cannot read it, and must not try to "upgrade" it.
    return { kind: 'too-new', version }
  }
  const drain = readDrainReport(ledgerPath)
  if (!drain.drained) {
    return { kind: 'drained-false', reason: drain.reason }
  }
  raiseTransitionMarker(ledgerPath, now)
  // `openLedgerDatabase` performs the migration inside one transaction (all steps, then the stamp),
  // which is the write barrier: an old verifier's INSERT waits on it and then finds the marker. If it
  // throws, the marker deliberately stays up — a failed migration must not look finished to the next
  // verifier — and the next run re-checks from the drain point instead of assuming the file is fine.
  const db = openLedgerDatabase(ledgerPath)
  const store = ledgerStoreOn(db)
  try {
    // The one record that a migration happened — read by the upgrade card and by boot. It is written
    // by the new schema, strictly after the migration itself.
    store.appendProjectEventOnce({
      projectId: '',
      kind: 'note',
      dedupeKey: `migration-done:${String(version)}:${String(LEDGER_SCHEMA_VERSION)}`,
      payload: JSON.stringify({
        fromVersion: version,
        toVersion: LEDGER_SCHEMA_VERSION,
        at: now
      }),
      at: now
    })
  } finally {
    store.close()
  }
  clearTransitionMarker(ledgerPath)
  return { kind: 'migrated', from: version, to: LEDGER_SCHEMA_VERSION }
}

/**
 * The file's stamp, read without the ledger's own open path: `openLedgerDatabase` refuses a *newer*
 * stamp as unreadable, which is right everywhere else and exactly wrong here — "this build is older
 * than the file" is a state this command has to report, not an error to throw over.
 */
function readUserVersion(ledgerPath: string): number {
  const db = new SyncDatabase(ledgerPath)
  try {
    return Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  } finally {
    db.close()
  }
}

export function migrateCommand(ctx: HandlerContext): void {
  const ledgerPath = stewardLedgerPath()
  const result = migrateLedgerNow(ledgerPath)
  const exitCode = report(ctx.json, result, ledgerPath)
  if (exitCode !== 0) {
    process.exitCode = exitCode
  }
}

/**
 * Print the outcome and say whether it counts as success. "Already at v9" and "migrated" are
 * success; "not drained" is not a failure of the command but is not done either, and exits 3 so a
 * caller that waits for the upgrade can tell it apart from an error (1) — the same distinction
 * `verify`'s refusals make with 2.
 */
function report(json: boolean, result: MigrateResult, ledgerPath: string): number {
  if (json) {
    console.log(JSON.stringify({ ...result, ledger: ledgerPath }, null, 2))
  } else {
    console.log(humanLine(result, ledgerPath))
  }
  switch (result.kind) {
    case 'steady':
    case 'migrated':
      return 0
    case 'drained-false':
      return 3
    case 'missing':
    case 'too-new':
      return 1
  }
}

function humanLine(result: MigrateResult, ledgerPath: string): string {
  switch (result.kind) {
    case 'steady':
      return `ledger already at v${String(result.version)}\nledger: ${ledgerPath}`
    case 'migrated':
      return `migrated: ${String(result.from)}->${String(result.to)}\nledger: ${ledgerPath}`
    case 'drained-false':
      return `drained: false (${result.reason}); nothing was changed\nledger: ${ledgerPath}`
    case 'too-new':
      return `the ledger is at v${String(result.version)}, newer than this build; it was not touched\nledger: ${ledgerPath}`
    case 'missing':
      return `no steward ledger at ${ledgerPath}; nothing to migrate`
  }
}
