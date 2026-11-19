/**
 * The v10 table as DDL, plus its version registration — one table, and the same one-text rule the
 * v9 module follows: a fresh file and an upgraded one cannot disagree about the shape.
 *
 * Why v10 instead of folding this table into v9: builds of this branch already stamped files at v9,
 * and `inspectLedger` reports a stamped file that lacks one of its own tables as unreadable. A pure
 * `CREATE TABLE IF NOT EXISTS` step at a new version upgrades those files in place; folding it into
 * v9 would strand them.
 *
 * Purely additive (C-M4-19): one new table, no column touched.
 */
export const V10_TABLE_DDL = `

CREATE TABLE IF NOT EXISTS steward_schedules (
  id TEXT PRIMARY KEY,
  projectId TEXT NOT NULL,
  rrule TEXT NOT NULL,
  text TEXT NOT NULL,
  parserVersion INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  nextAt INTEGER,
  materializedUntil INTEGER,
  semanticsPinned TEXT,
  createdAt INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS steward_schedules_project ON steward_schedules (projectId, id);
`

/** v10's entries for `LEDGER_TABLES_ADDED_IN`: the schedule table first appeared in v10. */
export const V10_TABLES_ADDED_IN = {
  steward_schedules: 10
} as const
