import type { SqliteRow } from '../../sqlite/sqlite-statement'
import { STEWARD_LEDGER_UNREADABLE } from './errors'
import type { RunState, StewardProject, StewardRun, StewardTask } from './types'

/** Every run column in the order the store binds and reads them. */
export const RUN_COLUMNS =
  'id, taskId, agent, agent_command, providerSessionId, launchCommand, cwd, environmentId, agent_args, agent_env, state, startedAt, endedAt, pty_id, worktree_id'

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
    createdAt: Number(row.createdAt)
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
    endedAt: row.endedAt === null || row.endedAt === undefined ? null : Number(row.endedAt)
  }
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

function toProjectKind(value: SqliteRow[string]): StewardProject['kind'] {
  if (value === 'git' || value === 'folder') {
    return value
  }
  throw new Error(STEWARD_LEDGER_UNREADABLE)
}

function toPermissionLevel(value: SqliteRow[string]): StewardProject['permissionLevel'] {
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

export function requireRow(row: SqliteRow | undefined, description: string): SqliteRow {
  if (!row) {
    throw new Error(`steward ledger is missing ${description}`)
  }
  return row
}
