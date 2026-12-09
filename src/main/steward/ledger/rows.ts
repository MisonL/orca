import type { SqliteRow } from '../../sqlite/sqlite-statement'
import { STEWARD_LEDGER_UNREADABLE } from './errors'
import type {
  RunState,
  StewardEvent,
  StewardProject,
  StewardProjectEvent,
  StewardRun,
  StewardRunSummary,
  StewardTask
} from './types'

/**
 * The run columns `startRun` inserts, in the order it binds them. This is also the INSERT column list
 * and nothing else: a SELECT needs the v8 columns too, and adding those here would break the fixed
 * placeholder list. Reads use `RUN_SELECT_COLUMNS`.
 */
export const RUN_COLUMNS =
  'id, taskId, agent, agent_command, providerSessionId, launchCommand, cwd, environmentId, agent_args, agent_env, state, startedAt, endedAt, pty_id, worktree_id'

/** The v8 columns every run read must carry alongside `RUN_COLUMNS`. */
export const RUN_V8_COLUMNS = ['attemptOf', 'baseSha'] as const

/** Every run column the store reads, in schema order (pre-v8 columns first, then `RUN_V8_COLUMNS`). */
export const RUN_SELECT_COLUMNS = [RUN_COLUMNS, ...RUN_V8_COLUMNS].join(', ')

/** `RUN_SELECT_COLUMNS` addressed through the run table's `r` alias, for queries that join another ledger table. */
export const RUN_COLUMNS_JOINED = RUN_SELECT_COLUMNS.split(', ')
  .map((column) => `r.${column}`)
  .join(', ')

/** Every event column in the order the store reads them. */
export const EVENT_COLUMNS = 'id, runId, kind, payload, at'

/** Every project-event column in the order the store reads them. */
export const PROJECT_EVENT_COLUMNS =
  'id, projectId, kind, payload, at, handledAt, runId, taskId, dedupeKey'

/** Every event kind this build can read. A new kind is admitted here, in `types.ts` and in the view types. */
const EVENT_KINDS: ReadonlySet<string> = new Set<StewardEvent['kind']>([
  'started',
  'prompt',
  'tool',
  'report',
  'human-input',
  'finished',
  'failed',
  'recovery',
  'archived',
  'human-action',
  'command',
  'evidence-bypass',
  'watchdog-terminated'
])

/** Same for project-level events; `admission-deferred` is silent in the view, not absent from the ledger. */
const PROJECT_EVENT_KINDS: ReadonlySet<string> = new Set<StewardProjectEvent['kind']>([
  'permission-changed',
  'note',
  'launch-failed',
  'decision-pending',
  'evidence-passed',
  'budget-stop',
  'stalled',
  'progress-stalled',
  'router-error',
  'interrupted',
  'admission-deferred',
  'budget-reservation-reclaimed'
])

/**
 * When the ledger last recorded anything about a run: its end, its start, or the newest event. Runs
 * that only ever started fall back to `startedAt`, so the value is always a real timestamp.
 */
const RUN_UPDATED_AT_SQL = `max(
  COALESCE(r.endedAt, r.startedAt),
  COALESCE((SELECT max(at) FROM steward_events WHERE runId = r.id), 0)
)`

/** Run rows joined to the project their task belongs to, with the columns `StewardRunSummary` adds. */
export const RUN_SUMMARY_SELECT_SQL = `SELECT ${RUN_COLUMNS_JOINED},
       COALESCE(t.projectId, '') AS projectId,
       ${RUN_UPDATED_AT_SQL} AS updatedAt,
       r.handledAt AS handledAt
  FROM steward_runs r
  LEFT JOIN steward_tasks t ON t.id = r.taskId`

export function toStewardProject(row: SqliteRow): StewardProject {
  return {
    id: String(row.id),
    worktreeId: String(row.worktreeId),
    kind: toProjectKind(row.kind),
    permissionLevel: toPermissionLevel(row.permissionLevel),
    createdAt: Number(row.createdAt)
  }
}

export function toStewardTask(row: SqliteRow): StewardTask {
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    goal: String(row.goal),
    acceptance: String(row.acceptance),
    state: toRunState(row.state),
    createdAt: Number(row.createdAt),
    attemptCount: Number(row.attemptCount ?? 0),
    acceptanceJson: toNullableString(row.acceptanceJson),
    parentTaskId: toNullableString(row.parentTaskId),
    handledAt: toNullableNumber(row.handledAt),
    source: String(row.source ?? '')
  }
}

export function toStewardRun(row: SqliteRow): StewardRun {
  return {
    id: String(row.id),
    taskId: String(row.taskId),
    agent: toAgent(row.agent),
    agentCommand: String(row.agent_command ?? ''),
    providerSessionId: toNullableString(row.providerSessionId),
    launchCommand: String(row.launchCommand),
    agentArgs: String(row.agent_args ?? ''),
    agentEnv: toAgentEnv(row.agent_env),
    cwd: String(row.cwd),
    environmentId: String(row.environmentId),
    // Pre-v5 rows carry the schema default: "no workspace recorded", not a workspace named "".
    worktreeId: String(row.worktree_id ?? ''),
    // Pre-v4 rows carry the schema default; boot reads that as "unknown", never as a live session.
    ptyId: String(row.pty_id ?? ''),
    state: toRunState(row.state),
    startedAt: Number(row.startedAt),
    endedAt: row.endedAt === null || row.endedAt === undefined ? null : Number(row.endedAt),
    attemptOf: toNullableString(row.attemptOf),
    baseSha: toNullableString(row.baseSha)
  }
}

export function toStewardRunSummary(row: SqliteRow): StewardRunSummary {
  return {
    ...toStewardRun(row),
    // A run whose task row is gone keeps an empty project rather than inventing one.
    projectId: String(row.projectId ?? ''),
    updatedAt: Number(row.updatedAt ?? 0),
    handled: isHandled(row.handledAt)
  }
}

export function toStewardEvent(row: SqliteRow): StewardEvent {
  return {
    id: Number(row.id),
    runId: String(row.runId),
    kind: toEventKind(row.kind),
    payload: String(row.payload),
    at: Number(row.at)
  }
}

export function toStewardProjectEvent(row: SqliteRow): StewardProjectEvent {
  return {
    id: Number(row.id),
    projectId: String(row.projectId),
    kind: toProjectEventKind(row.kind),
    payload: String(row.payload),
    at: Number(row.at),
    handled: isHandled(row.handledAt),
    runId: toNullableString(row.runId),
    taskId: toNullableString(row.taskId),
    dedupeKey: toNullableString(row.dedupeKey)
  }
}

/**
 * The marker column as the ledger publishes it. The timestamp itself stays inside the store — the
 * view only ever asks "has a person looked at this", and schema v7 exposes no `handledAt`.
 */
function isHandled(value: SqliteRow[string]): boolean {
  return value !== null && value !== undefined
}

// Columns are untyped at the SQLite boundary; refuse values this build cannot represent instead of coercing a corrupt row.
function toAgent(value: SqliteRow[string]): StewardRun['agent'] {
  if (value === 'claude') {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

export function toRunState(value: SqliteRow[string]): RunState {
  if (
    value === 'launching' ||
    value === 'running' ||
    value === 'recovering' ||
    value === 'finished' ||
    value === 'failed' ||
    value === 'needs-human' ||
    value === 'archived'
  ) {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

// Unknown kinds are refused rather than coerced: one unreadable kind would make the whole ledger unreadable.
export function toEventKind(value: SqliteRow[string]): StewardEvent['kind'] {
  if (typeof value === 'string' && EVENT_KINDS.has(value)) {
    return value as StewardEvent['kind']
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

export function toProjectEventKind(value: SqliteRow[string]): StewardProjectEvent['kind'] {
  if (typeof value === 'string' && PROJECT_EVENT_KINDS.has(value)) {
    return value as StewardProjectEvent['kind']
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

function toProjectKind(value: SqliteRow[string]): StewardProject['kind'] {
  if (value === 'git' || value === 'folder') {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

export function toPermissionLevel(value: SqliteRow[string]): StewardProject['permissionLevel'] {
  if (value === 'restricted' || value === 'standard' || value === 'full') {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

function toAgentEnv(value: SqliteRow[string]): Record<string, string> {
  const parsed: unknown = typeof value === 'string' ? parseJson(value) : undefined
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
  const env: Record<string, string> = {}
  for (const [key, entry] of Object.entries(parsed)) {
    if (typeof entry !== 'string') {
      throw new Error(STEWARD_LEDGER_UNREADABLE)
    }
    env[key] = entry
  }
  return env
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new Error(STEWARD_LEDGER_UNREADABLE)
  }
}

function toNullableString(value: SqliteRow[string]): string | null {
  return value === null || value === undefined ? null : String(value)
}

function toNullableNumber(value: SqliteRow[string]): number | null {
  return value === null || value === undefined ? null : Number(value)
}

export function requireRow(row: SqliteRow | undefined, description: string): SqliteRow {
  if (!row) {
    throw new Error(`steward ledger is missing ${description}`)
  }
  return row
}
