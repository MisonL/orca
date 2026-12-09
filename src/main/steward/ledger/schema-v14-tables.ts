/**
 * v14: look identity and look's own runtime facts (M5 §4.2/§4.7). `steward_tasks.source` (added by
 * the migration step, not here) says who created a task; these two tables hold the per-project look
 * state and the suggestions a look run recorded. Both are additive; no existing row is rewritten.
 */
export const V14_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS steward_look_state (
  projectId TEXT PRIMARY KEY,
  lastLookAt INTEGER,
  failureStreak INTEGER NOT NULL DEFAULT 0,
  pausedAt INTEGER,
  pausedReason TEXT,
  lastClassifiedRunId TEXT,
  updatedAt INTEGER
);

CREATE TABLE IF NOT EXISTS steward_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  runId TEXT NOT NULL,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  why TEXT NOT NULL,
  ask TEXT NOT NULL,
  link TEXT,
  status TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  resolvedAt INTEGER,
  updatedAt INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS steward_suggestions_run_key
  ON steward_suggestions (projectId, runId, key);

CREATE INDEX IF NOT EXISTS steward_suggestions_open
  ON steward_suggestions (projectId, key, status, resolvedAt);
`

export const V14_TABLES_ADDED_IN = {
  steward_look_state: 14,
  steward_suggestions: 14
} as const
