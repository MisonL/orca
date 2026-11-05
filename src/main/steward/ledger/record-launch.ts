import { randomUUID } from 'node:crypto'
import { isRestoreSpawnIntent } from '../../../shared/host-spawn-admission'
import { workspaceKindForWorktreeId } from '../../../shared/workspace-launch-kind'
import { getLedger } from './ledger-singleton'
import type { LedgerStore } from './store'
import type { StewardRun } from './types'

/** Goal of the standing task the ledger keeps for launches the steward did not dispatch itself. */
export const MANUAL_TASK_GOAL = '手动会话'

/**
 * One agent launch, as recorded in the ledger. `launchCommand` is display only; recovery rebuilds
 * argv from `agentArgs`/`agentEnv` in `cwd`, so those must be the values that actually took effect.
 */
export type AgentLaunchRecordInput = {
  worktreeId: string
  cwd: string
  /** Full command line the user saw; display only, never replayed verbatim. */
  launchCommand: string
  /** The launch arguments that took effect, without `--resume`. */
  agentArgs: string
  agentEnv: Record<string, string>
  /** Worktree path, or the remote host identifier for an SSH launch. */
  environmentId: string
  /** The steward task that dispatched this launch; null for a launch the user started by hand. */
  taskId: string | null
  agent: 'claude'
}

/** What a spawn commit supplies for a launch it just started. */
export type AgentLaunchSpawnFacts = {
  worktreeId: string
  cwd: string
  launchCommand: string
  agentArgs: string
  agentEnv: Record<string, string>
  environmentId: string
}

export type AgentLaunchGateInput = {
  agent: string | undefined
  isReattach: boolean | undefined
  spawnIntent: unknown
  resumeOrigin: unknown
  resumeProviderSession: unknown
}

/**
 * Only a fresh claude launch is a new run: a restore, resume, reattach or shell spawn continues
 * work the ledger already knows about, and recording it again would invent a recovery target.
 */
export function isRecordableAgentLaunch(input: AgentLaunchGateInput): boolean {
  return (
    input.agent === 'claude' &&
    input.isReattach !== true &&
    !isRestoreSpawnIntent(input.spawnIntent) &&
    input.resumeOrigin === undefined &&
    input.resumeProviderSession === undefined
  )
}

/**
 * Persist one launch. Idempotency deliberately does not apply here: a fresh launch has no provider
 * session yet, so `providerSessionId` is null and every launch is a genuinely new run. The session
 * hook binds the real id later, and binding archives a duplicate instead of overwriting history.
 */
export function recordAgentLaunch(store: LedgerStore, input: AgentLaunchRecordInput): StewardRun {
  const project = store.upsertProject({
    id: projectIdForWorktree(input.worktreeId),
    worktreeId: input.worktreeId,
    kind: workspaceKindForWorktreeId(input.worktreeId) === 'folder' ? 'folder' : 'git',
    // No launch carries a permission decision; the ledger starts every project at the neutral level.
    permissionLevel: 'standard'
  })
  const taskId = input.taskId ?? manualTaskId(store, project.id)
  const { run } = store.startRun({
    taskId,
    agent: input.agent,
    providerSessionId: null,
    launchCommand: input.launchCommand,
    agentArgs: input.agentArgs,
    agentEnv: input.agentEnv,
    cwd: input.cwd,
    environmentId: input.environmentId
  })
  return run
}

/**
 * Record a launch the spawn path already committed. Never throws: the PTY is live, and a ledger
 * problem must not turn a running session into a failed launch.
 */
export function recordSpawnedAgentLaunch(facts: AgentLaunchSpawnFacts): void {
  const ledger = getLedger()
  if (!ledger) {
    return
  }
  let created: StewardRun | null = null
  try {
    created = recordAgentLaunch(ledger, { ...facts, taskId: null, agent: 'claude' })
  } catch (error) {
    console.warn('[steward] failed to record agent launch:', error)
    // Best effort: when a run row was already created, the failure belongs to that run. A failure
    // before the row exists has nothing to attach to, and writing must not fail the launch either.
    const runId = created?.id
    if (runId) {
      try {
        ledger.appendEvent({
          runId,
          kind: 'failed',
          payload: JSON.stringify({ error: errorMessage(error) }),
          at: Date.now()
        })
      } catch (eventError) {
        console.warn('[steward] failed to record the launch failure event:', eventError)
      }
    }
  }
}

function projectIdForWorktree(worktreeId: string): string {
  return `project:${worktreeId}`
}

/** One standing manual task per project: every hand-started session joins it instead of spawning a task apiece. */
function manualTaskId(store: LedgerStore, projectId: string): string {
  const existing = store.findTaskByGoal(projectId, MANUAL_TASK_GOAL)
  if (existing) {
    return existing.id
  }
  return store.createTask({
    id: randomUUID(),
    projectId,
    goal: MANUAL_TASK_GOAL,
    acceptance: ''
  }).id
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
