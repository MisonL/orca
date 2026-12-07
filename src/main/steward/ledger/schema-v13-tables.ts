/**
 * v13: a persisted audit trail for the `steward.control` actions that belong to no project — the
 * global pause and resume (§8.2 requires who/what/why to outlive the action). A project control
 * hangs its audit on `steward_project_events`; a global one has no project to hang on, and a
 * console line dies with the process, so a restart would erase who paused the fleet and why.
 */
export const V13_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS steward_control_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  what TEXT NOT NULL,
  why TEXT NOT NULL,
  who TEXT NOT NULL,
  at INTEGER NOT NULL
);
`

export const V13_TABLES_ADDED_IN = {
  steward_control_audit: 13
} as const
