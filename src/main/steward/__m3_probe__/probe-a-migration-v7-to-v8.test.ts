/**
 * M3 rev5 探针 A：v7 账本 → v8 迁移三步顺序。
 *
 * 预期在当前代码上是「红」的：LEDGER_SCHEMA_VERSION 仍是 7、MIGRATION_STEPS 没有 [7] 档。
 * 文件分成三层，用来把「红」钉死在 v8 不存在上，而不是探针自己写错：
 *   1) fixture 自检：造出来的确实是一个自洽的 v7 文件；
 *   2) 迁移后断言（soft）：v8 该有的东西逐项列；当前缺什么一次看全；
 *   3) 红因断言：v7 必须被认出可升级，而不是判 unreadable。
 *
 * 为什么不用 `:memory:` 做迁移：`:memory:` 每个连接是独立数据库，openLedger 拿到的是
 * 一个新库，只会走 create 分支，永远测不到 inspect/migrate。第 1 组测试把这条限制本身
 * 钉住，也解释了本文件为何必须用临时文件。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { LEDGER_SCHEMA_VERSION } from '../ledger/schema'
import { openLedger, STEWARD_LEDGER_UNREADABLE } from '../ledger/store'

const PROBE_TARGET_VERSION = 8

/** v7 终态形状，全部字面量：不 import schema.ts 的常量当 DDL，避免「常量和 DDL 一起改错」时变绿。 */
const V7_SCHEMA_SQL = `
CREATE TABLE steward_projects (
  id TEXT PRIMARY KEY,
  worktreeId TEXT NOT NULL,
  kind TEXT NOT NULL,
  permissionLevel TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);

CREATE TABLE steward_tasks (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  goal TEXT NOT NULL,
  acceptance TEXT NOT NULL,
  state TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);

CREATE TABLE steward_runs (
  id TEXT PRIMARY KEY,
  taskId TEXT NOT NULL,
  agent TEXT NOT NULL,
  agent_command TEXT NOT NULL DEFAULT '',
  providerSessionId TEXT,
  launchCommand TEXT NOT NULL,
  cwd TEXT NOT NULL,
  environmentId TEXT NOT NULL,
  agent_args TEXT NOT NULL DEFAULT '',
  agent_env TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL,
  startedAt INTEGER NOT NULL,
  endedAt INTEGER,
  pty_id TEXT NOT NULL DEFAULT '',
  worktree_id TEXT NOT NULL DEFAULT '',
  handledAt INTEGER
);

CREATE INDEX steward_runs_taskId ON steward_runs (taskId);

CREATE TABLE steward_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX steward_events_runId ON steward_events (runId);

CREATE TABLE steward_project_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  at INTEGER NOT NULL,
  handledAt INTEGER
);

CREATE INDEX steward_project_events_project ON steward_project_events (projectId, id);
`

const PROJECT_ID = 'project:w1'
const TASK_ID = 'task-m3-a'
const RUN_ID = 'run-m3-a'
const NOW = 1_760_000_000_000

/** v7 里 steward_runs 有、v8 新增的列不在其中的那份清单，用来做「原 run 未被改动」的比较。 */
const V7_RUN_COLUMNS = [
  'id',
  'taskId',
  'agent',
  'agent_command',
  'providerSessionId',
  'launchCommand',
  'cwd',
  'environmentId',
  'agent_args',
  'agent_env',
  'state',
  'startedAt',
  'endedAt',
  'pty_id',
  'worktree_id',
  'handledAt'
] as const

function seedV7Ledger(dbPath: string): void {
  const db = new SyncDatabase(dbPath)
  try {
    db.exec(V7_SCHEMA_SQL)
    db.prepare(
      'INSERT INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES (?, ?, ?, ?, ?)'
    ).run(PROJECT_ID, 'w1', 'git', 'standard', NOW)
    db.prepare(
      'INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(TASK_ID, PROJECT_ID, 'old goal', '', 'needs-human', NOW)
    db.prepare(
      `INSERT INTO steward_runs
         (id, taskId, agent, agent_command, providerSessionId, launchCommand, cwd, environmentId,
          agent_args, agent_env, state, startedAt, endedAt, pty_id, worktree_id, handledAt)
       VALUES (?, ?, 'claude', 'claude', 'sess-1', 'claude --dangerously-skip-permissions', '/w', '/w',
               '--dangerously-skip-permissions', '{"A":"1"}', 'needs-human', ?, ?, 'pty-old', 'w1', NULL)`
    ).run(RUN_ID, TASK_ID, NOW - 1000, NOW - 500)
    db.prepare(
      "INSERT INTO steward_events (runId, kind, payload, at) VALUES (?, 'started', '{}', ?)"
    ).run(RUN_ID, NOW - 1000)
    db.exec('PRAGMA user_version = 7')
  } finally {
    db.close()
  }
}

function withTemporaryLedger(run: (dbPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'steward-probe-a-'))
  try {
    run(join(dir, 'ledger.db'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function raw<T>(dbPath: string, read: (db: SyncDatabase) => T): T {
  const db = new SyncDatabase(dbPath)
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function userVersion(dbPath: string): number {
  return raw(dbPath, (db) => Number(db.prepare('PRAGMA user_version').get()?.user_version ?? -1))
}

describe('探针 A：为什么必须用临时文件而不是 :memory:', () => {
  it('两个 :memory: 连接是两个独立数据库，openLedger 只会走 create 分支', () => {
    const first = openLedger(':memory:')
    const second = openLedger(':memory:')
    try {
      first.startRun({
        taskId: 'seed-task',
        agent: 'claude',
        providerSessionId: null,
        launchCommand: 'claude',
        cwd: '/w',
        environmentId: '/w'
      })
      expect(first.listRuns()).toHaveLength(1)
      expect(second.listRuns()).toHaveLength(0)
      // 新建库直接戳当前版本：这条在未来 v8 下同样成立，说明它测不到迁移。
      expect(first.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
      expect(second.getSchemaVersion()).toBe(LEDGER_SCHEMA_VERSION)
    } finally {
      first.close()
      second.close()
    }
  })
})

describe('探针 A：fixture 自检（证明红不是测试自己写错）', () => {
  it('造出来的文件是自洽的 v7：版本 7、5 张 v7 表、目标 run 在、没有 v8 的表', () => {
    withTemporaryLedger((dbPath) => {
      seedV7Ledger(dbPath)
      raw(dbPath, (db) => {
        expect(userVersion(dbPath)).toBe(7)
        const tables = new Set(
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()
            .map((row) => String(row.name))
        )
        for (const table of [
          'steward_projects',
          'steward_tasks',
          'steward_runs',
          'steward_events',
          'steward_project_events'
        ]) {
          expect(tables.has(table)).toBe(true)
        }
        expect(tables.has('steward_decisions')).toBe(false)
        expect(tables.has('steward_run_outcomes')).toBe(false)
        expect(db.prepare('SELECT * FROM steward_runs WHERE id = ?').get(RUN_ID)).toMatchObject({
          state: 'needs-human',
          pty_id: 'pty-old'
        })
      })
    })
  })

  it('fixture 能被当前 store 正常读回（v7 形状本身没写错）', () => {
    withTemporaryLedger((dbPath) => {
      seedV7Ledger(dbPath)
      const store = openLedger(dbPath)
      try {
        expect(store.getRun(RUN_ID)).toMatchObject({ state: 'needs-human', ptyId: 'pty-old' })
        expect(store.listOpenRuns().map((run) => run.id)).not.toContain(RUN_ID)
        expect(store.listProjectEvents(PROJECT_ID)).toHaveLength(0)
      } finally {
        store.close()
      }
    })
  })
})

describe('探针 A：v7 → v8 迁移后的全量断言（spec §3）', () => {
  it('user_version=8、三个新表、attemptCount 默认 0、dedupe 唯一部分索引、新列、原 run 未改动', () => {
    withTemporaryLedger((dbPath) => {
      seedV7Ledger(dbPath)
      const before = raw(dbPath, (db) =>
        db.prepare(`SELECT ${V7_RUN_COLUMNS.join(', ')} FROM steward_runs WHERE id = ?`).get(RUN_ID)
      )

      const store = openLedger(dbPath)
      try {
        // soft：v8 未落地时要一次看全「缺了哪几样」，而不是第一条断言就中止。
        expect.soft(store.getSchemaVersion()).toBe(PROBE_TARGET_VERSION)
        expect.soft(userVersion(dbPath)).toBe(PROBE_TARGET_VERSION)
      } finally {
        store.close()
      }

      raw(dbPath, (db) => {
        const tables = new Set(
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all()
            .map((row) => String(row.name))
        )
        expect
          .soft([...tables].sort())
          .toEqual(
            expect.arrayContaining([
              'steward_decisions',
              'steward_router_overrides',
              'steward_run_outcomes'
            ])
          )

        // 步骤 2 的列：带类型/约束/默认值，老账本才能 ADD COLUMN 成功。
        const taskColumns = new Map(
          db
            .prepare('PRAGMA table_info(steward_tasks)')
            .all()
            .map((row) => [String(row.name), row])
        )
        expect.soft(taskColumns.get('attemptCount')).toMatchObject({
          type: 'INTEGER',
          notnull: 1,
          dflt_value: '0'
        })
        expect.soft(taskColumns.has('parentTaskId')).toBe(true)
        expect.soft(taskColumns.has('acceptanceJson')).toBe(true)

        const runColumns = db
          .prepare('PRAGMA table_info(steward_runs)')
          .all()
          .map((row) => String(row.name))
        expect.soft(runColumns).toEqual(expect.arrayContaining(['attemptOf', 'baseSha']))

        const projectEventColumns = db
          .prepare('PRAGMA table_info(steward_project_events)')
          .all()
          .map((row) => String(row.name))
        expect
          .soft(projectEventColumns)
          .toEqual(expect.arrayContaining(['runId', 'taskId', 'dedupeKey']))

        // 步骤 3：依赖 dedupeKey 的部分唯一索引。
        const dedupe = db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get('steward_project_events_dedupe')
        expect.soft(dedupe).toBeDefined()
        const dedupeSql = String(dedupe?.sql ?? '')
        expect.soft(dedupeSql).toMatch(/UNIQUE/i)
        expect.soft(dedupeSql).toMatch(/dedupeKey/i)
        expect.soft(dedupeSql).toMatch(/WHERE\s+dedupeKey\s+IS\s+NOT\s+NULL/i)

        // 官方迁移不得动老数据：v7 的每一列都原样保留。
        const after = db
          .prepare(`SELECT ${V7_RUN_COLUMNS.join(', ')} FROM steward_runs WHERE id = ?`)
          .get(RUN_ID)
        expect.soft(after).toEqual(before)
        // 新列对老行取默认值（列不存在时只报「缺列」，不再用 no such column 掩盖上一条）。
        const attemptCountPresent = db
          .prepare('PRAGMA table_info(steward_tasks)')
          .all()
          .some((row) => row.name === 'attemptCount')
        expect.soft(attemptCountPresent).toBe(true)
        if (attemptCountPresent) {
          expect
            .soft(db.prepare('SELECT attemptCount FROM steward_tasks WHERE id = ?').get(TASK_ID))
            .toEqual({ attemptCount: 0 })
        }

        const runColumnsPresent = runColumns.includes('attemptOf') && runColumns.includes('baseSha')
        expect.soft(runColumnsPresent).toBe(true)
        if (runColumnsPresent) {
          expect
            .soft(
              db.prepare('SELECT attemptOf, baseSha FROM steward_runs WHERE id = ?').get(RUN_ID)
            )
            .toEqual({ attemptOf: null, baseSha: null })
        }
      })
    })
  })
})

describe('探针 A：当前红因（v8 不存在）', () => {
  it('v7 账本必须被认出可升级，而不是判 unreadable；升级后版本应为 8', () => {
    withTemporaryLedger((dbPath) => {
      seedV7Ledger(dbPath)
      let error: unknown = null
      let store: ReturnType<typeof openLedger> | null = null
      try {
        store = openLedger(dbPath)
      } catch (caught) {
        error = caught
      } finally {
        store?.close()
      }
      // 若这里失败，说明 v7 在 inspectLedger 里被判 unreadable —— 那是另一类缺陷。
      expect(error === null ? null : String((error as Error).message)).not.toBe(
        STEWARD_LEDGER_UNREADABLE
      )
      expect(error).toBeNull()
      expect(userVersion(dbPath)).toBe(PROBE_TARGET_VERSION)
    })
  })
})
