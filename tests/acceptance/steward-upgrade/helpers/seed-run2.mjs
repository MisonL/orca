// Seed a run into a ledger, in exactly the shape the dispatch path writes one, so the upgrade
// acceptance can start a run without a UI that can dispatch it.
//
// The app's own `dispatchTask` writes: the task, then the run in `launching` with the recorded recipe
// (agent, command, args, env, cwd, workspace), and a `started` event naming its decision. The
// takeover then attaches the pty. This script writes the same rows for a run whose terminal was
// started separately — see `seed-run.mjs`'s caller for how that terminal is created.
//
// Usage: node seed-run.mjs <ledgerPath> <worktreeId> <runId> <ptyId>
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(import.meta.url)
const schema = require('./schema-cjs/schema.js')

const [ledgerPath, worktreeId, runId, ptyId, recipeJson] = process.argv.slice(2)
const recipe = recipeJson ? JSON.parse(recipeJson) : {}
if (!ledgerPath || !worktreeId || !runId) {
  console.error('usage: node seed-run.mjs <ledgerPath> <worktreeId> <runId> <ptyId>')
  process.exit(2)
}
const projectId = `project:${worktreeId}`
const cwd = recipe.cwd ?? worktreeId.slice(worktreeId.lastIndexOf('::') + 2)
const now = Date.now()
const taskId = `acceptance-task-${runId}`
const db = new DatabaseSync(ledgerPath)
try {
  // The app's acceptance rule: every table and column it requires must be here.
  const missing = []
  for (const table of schema.LEDGER_TABLES) {
    const present = new Set(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((r) => String(r.name))
    )
    if (present.size === 0) {
      missing.push(table)
    }
    for (const column of schema.LEDGER_TABLE_COLUMNS[table]) {
      if (!present.has(column)) {
        missing.push(`${table}.${column}`)
      }
    }
  }
  if (missing.length > 0) {
    console.error(JSON.stringify({ error: 'ledger does not read as the app schema', missing }))
    process.exit(1)
  }
  db.exec('BEGIN IMMEDIATE')
  db.prepare(
    'INSERT OR IGNORE INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES (?, ?, ?, ?, ?)'
  ).run(projectId, worktreeId, 'folder', 'standard', now)
  db.prepare(
    'INSERT INTO steward_tasks (id, projectId, goal, acceptance, state, createdAt, attemptCount, acceptanceJson) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    taskId,
    projectId,
    '升级验收：修复构建并把结果写进报告',
    '',
    'running',
    now,
    1,
    JSON.stringify({
      criteria: ['the run survives the upgrade in its daemon-owned terminal'],
      readonly: true
    })
  )
  // `running` on the pty the daemon owns: the shape the dispatcher ends with once the terminal answers.  // The pty is the session id the daemon lists, so boot's liveness probe can find the live worker.
  db.prepare(
    `INSERT INTO steward_runs (id, taskId, agent, agent_command, providerSessionId, launchCommand, cwd, environmentId, agent_args, agent_env, state, startedAt, pty_id, worktree_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    runId,
    taskId,
    'claude',
    recipe.agentCommand ?? '',
    recipe.providerSessionId ?? null,
    `steward-begin:${runId}`,
    cwd,
    cwd,
    recipe.agentArgs ?? '',
    JSON.stringify(recipe.agentEnv ?? {}),
    'running',
    now,
    ptyId ?? '',
    worktreeId
  )
  // Event ids are integers in the ledger (one column, two writers); the run id keeps them apart
  // from anything the app writes in this fresh file.
  const firstEventId = Number(
    db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS next FROM steward_events').get().next
  )
  db.prepare(
    'INSERT INTO steward_events (id, runId, kind, payload, at) VALUES (?, ?, ?, ?, ?)'
  ).run(firstEventId, runId, 'started', JSON.stringify({ decisionId: null }), now)
  db.exec('COMMIT')
  console.log(JSON.stringify({ seeded: { projectId, taskId, runId } }))
} finally {
  db.close()
}
