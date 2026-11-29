// Seed only the project row a real launch would have written, so a schedule can be created for it.
// Usage: node seed-project.mjs <ledgerPath> <worktreeId> [kind]
import { DatabaseSync } from 'node:sqlite'

const [ledgerPath, worktreeId, kind] = process.argv.slice(2)
if (!ledgerPath || !worktreeId) {
  console.error('usage: node seed-project.mjs <ledgerPath> <worktreeId>')
  process.exit(2)
}
const projectId = `project:${worktreeId}`
const db = new DatabaseSync(ledgerPath)
try {
  db.exec('BEGIN IMMEDIATE')
  db.prepare(
    'INSERT OR IGNORE INTO steward_projects (id, worktreeId, kind, permissionLevel, createdAt) VALUES (?, ?, ?, ?, ?)'
  ).run(projectId, worktreeId, kind ?? 'folder', 'standard', Date.now())
  db.exec('COMMIT')
  console.log(JSON.stringify({ projectId }))
} finally {
  db.close()
}
