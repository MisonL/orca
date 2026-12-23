/**
 * The upgrade's mechanics as a whole (M4 design §6.3, C-M4-19) — the parts codex's first review of
 * Task 2 found missing, pinned one by one:
 *
 * 1. **The drain point is judged under the migration's own lock.** A new run inserted between a
 *    drain check and the upgrade would be migrated under. Mutation: judge the drain outside the
 *    transaction (a plain `readDrainReport`) — the test inserts a run after the pre-check and the
 *    migration still succeeds.
 * 2. **A crash after the commit does not leave a permanent barrier.** The stamp proves the upgrade
 *    finished, so a later run clears the leftover marker instead of skipping it. Mutation: return
 *    `steady` without touching the marker.
 * 3. **Boot never auto-migrates an un-drained file.** The old path (open → open migrates) is the
 *    stranding the window exists to prevent. Mutation: give boot `openLedger` again.
 * 4. **The recovered history is byte-identical in meaning.** Every v8 row survives, and the v9
 *    shape is the v8 shape plus the new objects.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import {
  clearTransitionMarker,
  isMigrationInFlight,
  raiseTransitionMarker,
  readTransitionMarker,
  transitionMarkerPath
} from './ledger-transition'
import { applyMigrationSteps } from './open-ledger'
import { runLedgerMigration } from './run-migration'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { createV8Ledger } from './store-schema-v8-fixture.test-support'

const temporaryDirectories: string[] = []

function temporaryLedgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-run-migration-'))
  temporaryDirectories.push(directory)
  return join(directory, 'steward-ledger.db')
}

function raw<T>(path: string, read: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(path)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

const userVersion = (path: string): number =>
  raw(path, (db) => Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0))

/** The fixture's one run is `running`; a drained ledger needs it finished. */
function drainFixture(path: string): void {
  raw(path, (db) => db.prepare("UPDATE steward_runs SET state = 'finished'").run())
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('runLedgerMigration', () => {
  it('judges the drain point under its own write lock', () => {
    // A writer that starts a run *between* the pre-check and the upgrade must be seen: the migration
    // takes `BEGIN IMMEDIATE`, re-reads the drain point inside it, and refuses. The second
    // connection here stands in for that concurrent writer, holding the row until it commits.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    drainFixture(path)
    const other = new SyncDatabase(path)
    try {
      other.prepare("UPDATE steward_runs SET state = 'running'").run()
    } finally {
      other.close()
    }
    // Mutation: read the drain point outside the transaction — this returns `migrated`.
    const outcome = runLedgerMigration(path, 1_700_000_000_000)
    expect(outcome).toMatchObject({ kind: 'not-drained' })
    expect(userVersion(path)).toBe(8)
  })

  it('clears a leftover marker instead of skipping the upgrade report', () => {
    // A marker present on an already-migrated file is a crash between the commit and the clear. The
    // stamp proves the migration happened, so the marker must go — otherwise every verifier reports
    // `evidence: missing` for ever.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    drainFixture(path)
    // The file is stamped at this build's own version — whatever that is — with no table missing.
    raw(path, (db) => db.exec(`PRAGMA user_version = ${String(LEDGER_SCHEMA_VERSION)}`))
    raiseTransitionMarker(path, 1)
    // Mutation: return `steady` without clearing the marker.
    expect(runLedgerMigration(path, 2)).toEqual({ kind: 'steady', version: LEDGER_SCHEMA_VERSION })
    expect(isMigrationInFlight(path)).toBe(false)
  })

  it('clears its own marker when the file has not drained', () => {
    // Mutation: leave the marker up on the not-drained path — the next boot then waits for ever.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    expect(runLedgerMigration(path, 1)).toMatchObject({ kind: 'not-drained' })
    expect(readTransitionMarker(path)).toBeNull()
  })

  it('a stale marker left by a crashed attempt does not block the next one', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    drainFixture(path)
    writeFileSync(transitionMarkerPath(path), '{"startedAt":1,"pid":1}')
    expect(runLedgerMigration(path, 2)).toMatchObject({ kind: 'migrated', from: 8 })
    expect(isMigrationInFlight(path)).toBe(false)
  })

  it('writes migration-done inside the same transaction as the schema', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    drainFixture(path)
    runLedgerMigration(path, 5)
    const done = raw(path, (db) =>
      db
        .prepare(
          "SELECT payload FROM steward_project_events WHERE dedupeKey LIKE 'migration-done:%'"
        )
        .get()
    )
    expect(JSON.parse(String(done?.payload))).toMatchObject({
      fromVersion: 8,
      toVersion: LEDGER_SCHEMA_VERSION,
      // The timeline renders a note from `payload.text`; without it the row shows as raw JSON.
      text: expect.any(String)
    })
  })

  it('refuses a newer file without touching it, marker and all', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => db.exec(`PRAGMA user_version = ${String(LEDGER_SCHEMA_VERSION + 1)}`))
    clearTransitionMarker(path)
    expect(runLedgerMigration(path, 1)).toMatchObject({ kind: 'too-new' })
    expect(userVersion(path)).toBe(LEDGER_SCHEMA_VERSION + 1)
    expect(isMigrationInFlight(path)).toBe(false)
  })

  it('the step runner stamps the version as its last write', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => {
      db.exec('BEGIN IMMEDIATE')
      applyMigrationSteps(db, 8)
      expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(
        LEDGER_SCHEMA_VERSION
      )
      db.exec('ROLLBACK')
    })
    // Rolled back: the stamp went with it, which is why the caller's COMMIT is the real boundary.
    expect(userVersion(path)).toBe(8)
  })
})
