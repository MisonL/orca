/**
 * M3 rev5 探针 C：接管写回的条件 UPDATE 是否真的幂等。
 *
 * spec §3 的 `attachLaunchPty(runId, ptyId)` 是
 *   UPDATE steward_runs SET pty_id=?, state='running' WHERE id=? AND state='launching' AND pty_id=''
 * 本探针不依赖尚不存在的 store 方法，直接在 node:sqlite 上执行这条语句，验证：
 *   1) 第一次命中 1 行；
 *   2) 第二次命中 0 行（不重复接管、不覆写 pty）；
 *   3) 守卫真的拦住 needs-human（M1 终态不可复活）。
 * 若 steward_runs 缺列，把真实列清单打进报告。
 */
import { describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'

const CONDITIONAL_UPDATE =
  "UPDATE steward_runs SET pty_id = ?, state = 'running' WHERE id = ? AND state = 'launching' AND pty_id = ''"

type RunSeed = {
  id: string
  state: string
  ptyId: string
}

function seedRun(db: ReturnType<typeof openLedgerDatabase>, { id, state, ptyId }: RunSeed): void {
  db.prepare(
    `INSERT INTO steward_runs
       (id, taskId, agent, agent_command, providerSessionId, launchCommand, cwd, environmentId,
        agent_args, agent_env, state, startedAt, endedAt, pty_id, worktree_id, handledAt)
     VALUES (?, 't1', 'claude', 'claude', NULL, 'claude', '/w', '/w', '', '{}', ?, 1, NULL, ?, 'w1', NULL)`
  ).run(id, state, ptyId)
}

function runRow(db: ReturnType<typeof openLedgerDatabase>, id: string) {
  return db.prepare('SELECT id, state, pty_id FROM steward_runs WHERE id = ?').get(id)
}

describe('探针 C：接管写回的条件 UPDATE', () => {
  it('steward_runs 具备语句所需的列（否则如实报出当前列清单）', () => {
    const db = openLedgerDatabase(':memory:')
    try {
      const columns = db
        .prepare('PRAGMA table_info(steward_runs)')
        .all()
        .map((row) => String(row.name))
      // 失败时 vitest 会把这条期望里的实际列清单打出来，报告直接引用它。
      expect(columns).toEqual(
        expect.arrayContaining(['id', 'state', 'pty_id', 'taskId', 'worktree_id'])
      )
    } finally {
      db.close()
    }
  })

  it('第一次 changes=1，第二次 changes=0，且 pty 不被第二次覆写', () => {
    const db = openLedgerDatabase(':memory:')
    try {
      seedRun(db, { id: 'run-1', state: 'launching', ptyId: '' })
      const statement = db.prepare(CONDITIONAL_UPDATE)

      const first = statement.run('pty-A', 'run-1')
      expect(Number(first.changes)).toBe(1)
      expect(runRow(db, 'run-1')).toMatchObject({ state: 'running', pty_id: 'pty-A' })

      const second = statement.run('pty-B', 'run-1')
      expect(Number(second.changes)).toBe(0)
      // 第二次不命中：pty 仍是第一次写回的会话，没有被后到的接管覆盖。
      expect(runRow(db, 'run-1')).toMatchObject({ state: 'running', pty_id: 'pty-A' })
    } finally {
      db.close()
    }
  })

  it('守卫：needs-human 的 run 不会被接管（M1 终态不复活）', () => {
    const db = openLedgerDatabase(':memory:')
    try {
      seedRun(db, { id: 'run-human', state: 'needs-human', ptyId: '' })
      const result = db.prepare(CONDITIONAL_UPDATE).run('pty-X', 'run-human')
      expect(Number(result.changes)).toBe(0)
      expect(runRow(db, 'run-human')).toMatchObject({ state: 'needs-human', pty_id: '' })
    } finally {
      db.close()
    }
  })

  it('守卫：pty 已回填的 launching→running 行不会被第二个 pty 抢走', () => {
    const db = openLedgerDatabase(':memory:')
    try {
      seedRun(db, { id: 'run-2', state: 'running', ptyId: 'pty-existing' })
      const result = db.prepare(CONDITIONAL_UPDATE).run('pty-new', 'run-2')
      expect(Number(result.changes)).toBe(0)
      expect(runRow(db, 'run-2')).toMatchObject({ state: 'running', pty_id: 'pty-existing' })
    } finally {
      db.close()
    }
  })
})
