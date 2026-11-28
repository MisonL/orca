/**
 * `orca steward migrate` — the headless entrance to the v9 upgrade (M4 design §6.3, C-M4-19).
 *
 * The upgrade is deliberately not automatic: while a `verify` started before the new build may still
 * be running, migrating the file underneath it strands that write. So the rule is "migrate when the
 * file has drained", and a daemon-only user (who never opens the desktop) needs a way to make that
 * happen. The mechanics — the marker, the drain point judged under the write lock, the
 * `migration-done` record — live in `run-migration.ts`, shared with the daemon's boot check; this
 * file is the CLI's reading of the outcome and its exit code.
 */
import { existsSync } from 'node:fs'
import type { HandlerContext } from '../dispatch'
import { runLedgerMigration } from '../../main/steward/ledger/run-migration'
import { stewardLedgerPath } from './steward'

export type MigrateResult =
  | { kind: 'steady'; version: number }
  | { kind: 'too-new'; version: number }
  | { kind: 'missing' }
  | { kind: 'drained-false'; reason: string }
  | { kind: 'migrated'; from: number; to: number }

/** Bring the ledger to this build's version if — and only if — that is safe right now. */
export function migrateLedgerNow(ledgerPath: string, now: number = Date.now()): MigrateResult {
  if (!existsSync(ledgerPath)) {
    return { kind: 'missing' }
  }
  const outcome = runLedgerMigration(ledgerPath, now)
  return outcome.kind === 'not-drained'
    ? { kind: 'drained-false', reason: outcome.reason }
    : outcome
}

export async function migrateCommand(ctx: HandlerContext): Promise<void> {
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
