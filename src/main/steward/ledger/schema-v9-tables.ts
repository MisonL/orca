/**
 * The v9 tables as DDL, plus their version registrations — kept together so a table cannot be added
 * to the DDL without also being registered. `schema-columns.ts` holds the expected column lists. Split out of `schema.ts` (line budget) and out of `migrate-v8-to-v9.ts`
 * (which imports them, so putting them there would make `schema.ts` import from a module that
 * imports it back). Both consumers read the same text, so a fresh file and an upgraded one cannot
 * disagree about the shape.
 *
 * Every table is additive (C-M4-19): an older binary must still be able to read a v9 file.
 */
export const V9_TABLE_DDL = `

CREATE TABLE IF NOT EXISTS steward_origin_claims (
  projectId TEXT NOT NULL,
  originKey TEXT NOT NULL,
  decisionId INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (projectId, originKey)
);

CREATE TABLE IF NOT EXISTS steward_triggers (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  source TEXT NOT NULL,
  externalId TEXT NOT NULL UNIQUE,
  originKey TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  skipReason TEXT,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS steward_triggers_origin ON steward_triggers (projectId, originKey);
CREATE INDEX IF NOT EXISTS steward_triggers_state ON steward_triggers (state, at);

CREATE TABLE IF NOT EXISTS steward_schedule_occurrences (
  id TEXT PRIMARY KEY,
  scheduleId TEXT NOT NULL,
  projectId TEXT NOT NULL,
  at INTEGER NOT NULL,
  state TEXT NOT NULL,
  UNIQUE (scheduleId, at)
);

CREATE TABLE IF NOT EXISTS steward_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  pid INTEGER NOT NULL,
  fencing INTEGER NOT NULL DEFAULT 0,
  heartbeatAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steward_run_costs (
  runId TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  inputTokens INTEGER NOT NULL DEFAULT 0,
  outputTokens INTEGER NOT NULL DEFAULT 0,
  estimatedUsd REAL,
  source TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steward_budget_reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  projectId TEXT NOT NULL,
  runId TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  dayKey TEXT NOT NULL,
  estimatedUsd REAL NOT NULL,
  at INTEGER NOT NULL,
  heartbeatAt INTEGER NOT NULL,
  settledAt INTEGER
);

CREATE INDEX IF NOT EXISTS steward_budget_reservations_day
  ON steward_budget_reservations (dayKey, scope);

CREATE TABLE IF NOT EXISTS steward_remote_refs (
  refType TEXT NOT NULL,
  refKey TEXT NOT NULL,
  ref TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (refType, refKey),
  UNIQUE (refType, ref)
);

CREATE TABLE IF NOT EXISTS steward_control_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS steward_cursor (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);


INSERT OR IGNORE INTO steward_cursor (name, value) VALUES ('updatedAt', 0);
`

/** v9's entries for `LEDGER_TABLES_ADDED_IN`: every v9 table first appeared in v9. */
export const V9_TABLES_ADDED_IN = {
  steward_origin_claims: 9,
  steward_triggers: 9,
  steward_schedule_occurrences: 9,
  steward_lease: 9,
  steward_run_costs: 9,
  steward_budget_reservations: 9,
  steward_remote_refs: 9,
  steward_control_state: 9,
  steward_cursor: 9
} as const
