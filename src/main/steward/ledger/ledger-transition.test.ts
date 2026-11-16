/**
 * The v9 transition mode's contract (M4 design §6.3 / C-M4-19), tested against real files because
 * every property here is about *what is on disk* after an upgrade lands mid-flight:
 *
 * 1. an older ledger opens **as-is** under `allowMigrate: false` — the auto-migration that would
 *    strand a running `verify` does not happen;
 * 2. the drain point is reachable: a claim that already owns a `stalled-claim` card does not block
 *    the upgrade (nothing would ever answer it), while a claim still waiting to be judged does;
 * 3. the marker is a real barrier: present between raise and clear, and unreadable contents still
 *    count as "in flight".
 *
 * Every acceptance names the mutation that turns it red in its own comment.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stalledClaimKey } from '../stalled-claim-key'
import SyncDatabase from '../../sqlite/sync-database'
import {
  clearTransitionMarker,
  isMigrationInFlight,
  openLedgerTransitioning,
  raiseTransitionMarker,
  readDrainReport,
  readTransitionMarker,
  transitionMarkerPath
} from './ledger-transition'
import { openLedgerDatabase } from './open-ledger'
import { LEDGER_SCHEMA_VERSION } from './schema'
import { openLedger } from './store'
import { V8_SCHEMA_SQL, createV8Ledger } from './store-schema-v8-fixture.test-support'

const temporaryDirectories: string[] = []

function temporaryLedgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-transition-'))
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

function userVersion(path: string): number {
  return raw(path, (db) => Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0))
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('transition mode', () => {
  it('opens a v8 ledger as-is and reports transitioning', () => {
    // Mutation: drop `allowMigrate: false` in `openLedgerTransitioning` (i.e. migrate eagerly) —
    // the file is stamped v9 by the time the assertions read it and this test fails.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const opened = openLedgerTransitioning(path)
    expect(opened.state.kind).toBe('transitioning')
    if (opened.state.kind !== 'transitioning') {
      return
    }
    expect('store' in opened).toBe(false)
    expect(userVersion(path)).toBe(8)
  })

  it('hands out a store only for a file already at v9', () => {
    const path = temporaryLedgerPath()
    openLedger(path).close()
    const opened = openLedgerTransitioning(path)
    expect(opened.state).toEqual({ kind: 'steady' })
    if (!('store' in opened)) {
      return
    }
    expect(opened.store.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    opened.store.close()
  })

  it('creates a missing ledger at v9: nothing old can be stranded by it', () => {
    const path = temporaryLedgerPath()
    const opened = openLedgerTransitioning(path)
    expect(opened.state).toEqual({ kind: 'steady' })
    expect(userVersion(path)).toBe(LEDGER_SCHEMA_VERSION)
  })

  it('the owner path still refuses to run against a v8 file when migration is forbidden', () => {
    // The other half of C-M4-19's boundary: `allowMigrate: false` must not become a general "open
    // anything" switch — the connection is readable, but a store built on it would query v9 columns.
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const db = openLedgerDatabase(path, { allowMigrate: false })
    try {
      expect(() => db.prepare('SELECT triggerJson FROM steward_decisions').all()).toThrow(
        /no such column/
      )
    } finally {
      db.close()
    }
  })
})

describe('drain point', () => {
  it('is drained for a ledger with no runs and no claims', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => db.prepare("UPDATE steward_runs SET state = 'finished'").run())
    expect(readDrainReport(path)).toMatchObject({ drained: true })
  })

  it('a v8 ledger whose fixture run is still running is not drained', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const report = readDrainReport(path)
    expect(report.drained).toBe(false)
    expect(report.reason).toContain('run1')
  })

  it('a pending claim waiting to be judged blocks the upgrade', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => {
      db.prepare("UPDATE steward_runs SET state = 'finished'").run()
      db.prepare(
        `INSERT INTO steward_decisions (projectId, taskId, runId, triggerId, stage, ruleVersion,
           snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson)
         VALUES ('p1', 't1', NULL, 'message:p1:live', 'pending', 1, '', '', 10, 'wait', 'wait', '', '{}')`
      ).run()
    })
    const report = readDrainReport(path)
    // Mutation: drop the `NOT EXISTS` clause — the stalled-claim case below then blocks and its own
    // test fails; mutation: drop the whole pending query — this test fails.
    expect(report.drained).toBe(false)
    expect(report.reason).toContain('claim')
  })

  it('a pending claim that already owns a stalled-claim card does not block', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    const decisionId = raw(path, (db) => {
      db.prepare("UPDATE steward_runs SET state = 'finished'").run()
      const inserted = db
        .prepare(
          `INSERT INTO steward_decisions (projectId, taskId, runId, triggerId, stage, ruleVersion,
             snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson)
           VALUES ('p1', 't1', NULL, 'message:p1:lost', 'pending', 1, '', '', 10, 'wait', 'wait', '', '{}')`
        )
        .run()
      const id = Number(inserted.lastInsertRowid)
      db.prepare(
        `INSERT INTO steward_project_events (projectId, kind, payload, at, dedupeKey)
         VALUES ('p1', 'router-error', '{"detail":"stuck"}', 11, ?)`
      ).run(stalledClaimKey(id))
      return id
    })
    expect(stalledClaimKey(decisionId)).toBe(`stalled-claim:${String(decisionId)}`)
    // Mutation: match the card by `LIKE '%stalled-claim%'` on an unrelated column, or key the card by
    // position instead of decision id — this test fails because no card is recognised.
    expect(readDrainReport(path)).toMatchObject({ drained: true })
  })

  it('a stalled claim on a different decision does not excuse a fresh one', () => {
    const path = temporaryLedgerPath()
    createV8Ledger(path)
    raw(path, (db) => {
      db.prepare("UPDATE steward_runs SET state = 'finished'").run()
      const old = db
        .prepare(
          `INSERT INTO steward_decisions (projectId, taskId, runId, triggerId, stage, ruleVersion,
             snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson)
           VALUES ('p1', 't1', NULL, 'message:p1:old', 'pending', 1, '', '', 10, 'wait', 'wait', '', '{}')`
        )
        .run()
      db.prepare(
        `INSERT INTO steward_project_events (projectId, kind, payload, at, dedupeKey)
         VALUES ('p1', 'router-error', '{}', 11, ?)`
      ).run(stalledClaimKey(Number(old.lastInsertRowid)))
      db.prepare(
        `INSERT INTO steward_decisions (projectId, taskId, runId, triggerId, stage, ruleVersion,
           snapshotJson, snapshotDigest, at, rule, verdictKind, reason, inputJson)
         VALUES ('p1', 't1', NULL, 'message:p1:new', 'pending', 1, '', '', 12, 'wait', 'wait', '', '{}')`
      ).run()
    })
    expect(readDrainReport(path).drained).toBe(false)
  })

  it('an old ledger with no decisions table is drained once its runs are', () => {
    const path = temporaryLedgerPath()
    raw(path, (db) => {
      db.exec(V8_SCHEMA_SQL.replace(/CREATE TABLE steward_decisions[\s\S]*?\);/, ''))
      db.exec('PRAGMA user_version = 7')
    })
    expect(readDrainReport(path)).toMatchObject({ drained: true })
  })
})

describe('transition marker', () => {
  it('lives beside the ledger and reports presence between raise and clear', () => {
    const path = temporaryLedgerPath()
    expect(transitionMarkerPath(path)).toBe(join(join(path, '..'), 'steward-ledger.migrating'))
    raiseTransitionMarker(path, 1_700_000_000_000)
    // Mutation: write the marker inside the ledger's directory as a table instead of a file — old
    // binaries cannot see it, and this assertion fails because there is no file.
    expect(isMigrationInFlight(path)).toBe(true)
    expect(readTransitionMarker(path)).toEqual({
      startedAt: 1_700_000_000_000,
      pid: process.pid
    })
    clearTransitionMarker(path)
    expect(isMigrationInFlight(path)).toBe(false)
    expect(readTransitionMarker(path)).toBeNull()
  })

  it('is private to the user that wrote it', () => {
    const path = temporaryLedgerPath()
    raiseTransitionMarker(path, 1)
    expect(statSync(transitionMarkerPath(path)).mode & 0o777).toBe(0o600)
  })

  it('unreadable contents still count as a migration in flight', () => {
    const path = temporaryLedgerPath()
    writeFileSync(transitionMarkerPath(path), 'not json')
    // Mutation: let `readTransitionMarker` return null on a parse error — the barrier vanishes
    // exactly when someone left a broken one, and this test fails.
    expect(readTransitionMarker(path)).toEqual({ malformed: true })
    expect(isMigrationInFlight(path)).toBe(true)
  })

  it('clearing an absent marker is a no-op', () => {
    const path = temporaryLedgerPath()
    expect(() => clearTransitionMarker(path)).not.toThrow()
  })

  it('round-trips a raised marker through a real read', () => {
    const path = temporaryLedgerPath()
    raiseTransitionMarker(path, 42)
    const contents = JSON.parse(readFileSync(transitionMarkerPath(path), 'utf8')) as {
      startedAt: number
    }
    expect(contents.startedAt).toBe(42)
  })
})
