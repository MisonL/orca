// One snapshot of the run, its events and its triggers, from the ledger alone (read-only).
// Usage: node ledger-read.mjs <ledger> <outFile> <runId>
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'

const [ledger, outFile, runId] = process.argv.slice(2)
const db = new DatabaseSync(ledger, { readOnly: true })
const q = (sql, ...args) => db.prepare(sql).all(...args)
const result = {
  userVersion: q('PRAGMA user_version')[0]?.user_version ?? null,
  run: q(
    'SELECT id, state, pty_id AS ptyId, taskId, startedAt, endedAt, providerSessionId FROM steward_runs WHERE id = ?',
    runId
  ),
  runs: q('SELECT id, state, pty_id AS ptyId FROM steward_runs ORDER BY startedAt'),
  events: q('SELECT id, kind, at, payload FROM steward_events WHERE runId = ? ORDER BY at', runId),
  counts: q('SELECT kind, COUNT(*) AS n FROM steward_events GROUP BY kind'),
  triggers: q('SELECT id, source, state, skipReason FROM steward_triggers ORDER BY at'),
  decisions: q('SELECT id, rule, verdictKind, stage, reason FROM steward_decisions ORDER BY at'),
  projectEvents: q('SELECT id, kind, payload, at FROM steward_project_events ORDER BY at')
}
db.close()
writeFileSync(outFile, JSON.stringify(result, null, 2))
console.log(
  JSON.stringify({
    run: result.run,
    events: result.events.map((e) => e.kind),
    triggers: result.triggers.length
  })
)
