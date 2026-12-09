import { randomUUID } from 'node:crypto'
import type { SleepingAgentLaunchConfig } from '../../../shared/agent-session/lifecycle/agent-session-resume'
import { isRestoreSpawnIntent } from '../../../shared/host-spawn-admission'
import type { TerminalExitCause } from '../../../shared/terminal/pty/lifecycle/terminal-exit-cause'
import { workspaceKindForWorktreeId } from '../../../shared/workspace-launch-kind'
import { emitStewardChanged } from './change-notifier'
import { getLedger } from './ledger-singleton'
import { permissionLevelForRecipe } from './permission-level'
import { isLookTask } from '../look/look-identity'
import type { LedgerStore } from './store'
import type { StewardRun } from './types'

/** Goal of the standing task the ledger keeps for launches the steward did not dispatch itself. */
export const MANUAL_TASK_GOAL = '手动会话'

/**
 * The identity marker a dispatched launch carries in its environment (design §2.2 step 3). The spawn
 * commit reads only this: no cwd match, no argv prefix, no time window — those cannot tell a
 * dispatched launch from the user's own session in the same worktree (§0 #12).
 */
export const STEWARD_RUN_ENV = 'ORCA_STEWARD_RUN'

/** The steward task the marked run belongs to; recorded with the run, not re-derived at the spawn. */
export const STEWARD_TASK_ENV = 'ORCA_STEWARD_TASK'

/**
 * One agent launch, as recorded in the ledger. `launchCommand` is display only; recovery rebuilds
 * argv from `agentArgs`/`agentEnv` in `cwd`, so those must be the values that actually took effect.
 */
export type AgentLaunchRecordInput = {
  worktreeId: string
  cwd: string
  /** Full command line the user saw; display only, never replayed verbatim. */
  launchCommand: string
  /** The binary that actually started; omitted or empty means the agent's default command. */
  agentCommand?: string
  /** The launch arguments that took effect, without `--resume`. */
  agentArgs: string
  agentEnv: Record<string, string>
  /** The local working directory the launch ran in; the ledger only records this host's launches. */
  environmentId: string
  /** The steward task that dispatched this launch; null for a launch the user started by hand. */
  taskId: string | null
  agent: 'claude'
  /** The daemon session the spawn commit started it in, so boot can judge whether it is still alive. */
  ptyId?: string
}

/** What a spawn commit supplies for a launch it just started. */
export type AgentLaunchSpawnFacts = {
  worktreeId: string
  cwd: string
  launchCommand: string
  agentCommand: string
  agentArgs: string
  agentEnv: Record<string, string>
  environmentId: string
  ptyId?: string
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
    // The level the launch actually ran at, derived from the arguments that took effect: a bypass
    // flag means full access. Seeding a fixed level here would make the ledger state a permission
    // decision the launch never made. `upsertProject` leaves an existing project's level alone, so a
    // level the user chose is never overwritten by a later launch.
    permissionLevel: permissionLevelForRecipe(input.agentArgs, input.agentCommand ?? '')
  })
  const taskId = input.taskId ?? manualTaskId(store, project.id)
  const { run } = store.startRun({
    taskId,
    agent: input.agent,
    providerSessionId: null,
    launchCommand: input.launchCommand,
    // Recorded verbatim: recovery reads an absent command as "fall back to claude + agentArgs",
    // while substituting a default here would make the ledger claim a command the launch never had.
    agentCommand: input.agentCommand ?? '',
    agentArgs: input.agentArgs,
    agentEnv: input.agentEnv,
    cwd: input.cwd,
    environmentId: input.environmentId,
    // The workspace the launch happened in; recovery puts the terminal back there.
    worktreeId: input.worktreeId,
    ptyId: input.ptyId ?? ''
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
  const dispatched = claimDispatchedLaunch(ledger, facts)
  if (dispatched !== 'unclaimed') {
    if (dispatched === 'claimed') {
      emitStewardChanged('run')
    }
    return
  }
  let created: StewardRun | null = null
  try {
    created = recordAgentLaunch(ledger, { ...facts, taskId: null, agent: 'claude' })
    emitStewardChanged('run')
  } catch (error) {
    // Not a warning: the agent is already running, and it is now running untracked. Nothing will
    // ever list, recover or end it, so the user is told which launch went missing and why.
    console.error(
      `[steward] agent launched but could not be recorded in the ledger (${facts.cwd}): ` +
        'the session is running and will not appear in the ledger or be recovered',
      error
    )
    // Best effort: when a run row was already created, the failure belongs to that run. A failure
    // before the row exists is the worst case — the PTY is live and no run records it — and it is
    // the case the error above is worded for. `startRun` is the last step that can fail, so every
    // reachable failure lands here with no run id and writes nothing. Never invent a run id here: a
    // fabricated run would become a recovery target.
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
        console.error(
          `[steward] run ${runId} was recorded but its launch failure could not be written:`,
          eventError
        )
      }
    }
  }
}

/** What a spawn commit did about the dispatch marker: claimed its run, found nothing to claim, or failed. */
type DispatchClaim = 'claimed' | 'unclaimed' | 'broken'

/**
 * The takeover branch (design §2.2 step 4): a launch that carries a steward run marker claims the run
 * a dispatch recorded before spawning, instead of becoming a launch of its own. The claim is one
 * conditional update on a run that is still `launching` with no pty, so a launch the ledger is not
 * waiting for — a marker that names a run already running, already ended, or no run at all — answers
 * `unclaimed` and falls through to the ordinary path, which records it like any other session.
 *
 * A claim that *throws* is retried once: the run it belongs to costs one write, and a transient write
 * failure must not leave the launch with the placeholder recipe below. If the second attempt fails too,
 * the run is retired (see `retireUnclaimableDispatch`) rather than left for recovery to replay.
 */
function claimDispatchedLaunch(ledger: LedgerStore, facts: AgentLaunchSpawnFacts): DispatchClaim {
  const runId = facts.agentEnv[STEWARD_RUN_ENV]
  if (runId === undefined || runId === '') {
    return 'unclaimed'
  }
  const claim = {
    ptyId: facts.ptyId ?? '',
    worktreeId: facts.worktreeId,
    agentCommand: facts.agentCommand,
    agentArgs: facts.agentArgs,
    agentEnv: facts.agentEnv,
    launchCommand: facts.launchCommand
  }
  let failure: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return ledger.takeoverLaunch(runId, claim) ? 'claimed' : 'unclaimed'
    } catch (error) {
      failure = error
    }
  }
  retireUnclaimableDispatch(ledger, runId, failure)
  return 'broken'
}

/**
 * End a dispatch whose claim kept failing, instead of leaving it as `launching` with the
 * `steward-begin:<runId>` sentinel and the placeholder recipe.
 *
 * That shape is a live recovery target, and replaying it would run `claude` with **no permission
 * flag** — a restricted dispatch silently relaunched at the CLI's default level. The row keeps the
 * placeholder recipe (it is a record of what the ledger knew at the time); what this removes is its
 * **replayability**: `planRecovery` skips terminal runs, so a `failed` row is never executed again.
 * A person is asked instead, with the same `router-error` card every dispatch failure writes.
 * A launch the ledger is not waiting for (already running, already ended) is left alone.
 */
function retireUnclaimableDispatch(ledger: LedgerStore, runId: string, failure: unknown): void {
  console.error(
    `[steward] the launch marked as run ${runId} could not be taken over; ` +
      'it was not recorded a second time',
    failure
  )
  try {
    const run = ledger.getRun(runId)
    if (run === null || run.state !== 'launching') {
      return
    }
    const at = Date.now()
    ledger.finishRun(runId, 'failed', at, {
      kind: 'failed',
      payload: JSON.stringify({ reason: 'launch-unclaimed', detail: errorMessage(failure) }),
      at
    })
    // A look owes nobody an answer (M5 §4.8): its launch failure pauses the look instead of asking.
    const owner = ledger.getRun(runId)?.taskId ?? null
    if (owner !== null && !isLookTask(ledger, owner)) {
      ledger.appendProjectEventOnce({
        projectId: run.projectId,
        kind: 'router-error',
        // Same key the router's `cardKeyForFailure` builds for a run: `runId` is always a UUID (no `:`
        // or `/`), so its `encodeURIComponent` is the id itself. If run ids ever gain other characters,
        // both halves must encode together or the two writers stop sharing one card.
        dedupeKey: `failure:${runId}`,
        payload: JSON.stringify({ reason: 'launch-unclaimed' }),
        runId,
        taskId: run.taskId
      })
    }
    emitStewardChanged('run')
  } catch (error) {
    console.error(`[steward] run ${runId} could not be retired after a failed takeover:`, error)
  }
}

/** What proved a launch never became a run: why it ended and the exit cause the host reported. */
export type AgentLaunchFailure = {
  reason: 'agent_session_exited_during_start'
  cause: TerminalExitCause
}

/** The recipe a spawn commit carries for a fresh launch; a failure record needs only these three. */
export type AgentLaunchFailureRecord = Pick<
  AgentLaunchSpawnFacts,
  'worktreeId' | 'agentCommand' | 'agentArgs'
>

/**
 * Record a launch that died before its run row existed: the agent session exited during start, so
 * `commitPtySpawn` returned before anything reached `steward_runs`.
 *
 * The project row is still created — the user pointed at a workspace, and a failure with no project
 * would have nowhere to appear — at the level the recipe actually ran at, derived the same way a
 * successful launch derives it. `upsertProject` never overwrites a level the user chose.
 *
 * The payload carries only the reason and the exit cause. It is shown without the sensitive-field
 * opt-in, so argv, env and the launch command must never reach it (D-M2-4).
 *
 * Never throws: the registration was already rejected, and a ledger problem must not turn one
 * failed launch into two.
 */
export function recordLaunchFailure(
  record: AgentLaunchFailureRecord,
  detail: AgentLaunchFailure
): void {
  const ledger = getLedger()
  if (!ledger) {
    return
  }
  try {
    const project = ledger.upsertProject({
      id: projectIdForWorktree(record.worktreeId),
      worktreeId: record.worktreeId,
      kind: workspaceKindForWorktreeId(record.worktreeId) === 'folder' ? 'folder' : 'git',
      permissionLevel: permissionLevelForRecipe(record.agentArgs, record.agentCommand)
    })
    ledger.appendProjectEvent(project.id, 'launch-failed', JSON.stringify(detail))
    emitStewardChanged('project', project.id)
  } catch (error) {
    console.error(
      `[steward] agent launch in ${record.worktreeId} failed before it could be recorded:`,
      error
    )
  }
}

/** What a lane passes in for a spawn it is about to commit; every field is whatever reached the commit. */
export type AgentLaunchRecordFacts = {
  worktreeId?: string
  launchConfig?: SleepingAgentLaunchConfig
  /** The agent the lane resolved for this spawn; only `'claude'` is a run the ledger tracks. */
  agent?: string
  isReattach?: boolean
  spawnIntent?: unknown
  resumeOrigin?: unknown
  resumeProviderSession?: unknown
  launchCommand?: string
}

/**
 * The ledger recipe for the launch a spawn commit just started, or null when nothing new started.
 * Both lanes call this: what they need is only "a fresh claude launch with a worktree and a
 * recipe", and keeping the decision in one place keeps the two lanes from drifting apart.
 */
export function launchRecordFor(facts: AgentLaunchRecordFacts): {
  worktreeId: string
  agentCommand: string
  agentArgs: string
  agentEnv: Record<string, string>
} | null {
  const { worktreeId, launchConfig } = facts
  if (!worktreeId || !launchConfig || facts.launchCommand === undefined) {
    return null
  }
  if (
    !isRecordableAgentLaunch({
      agent: facts.agent,
      isReattach: facts.isReattach,
      spawnIntent: facts.spawnIntent,
      resumeOrigin: facts.resumeOrigin,
      resumeProviderSession: facts.resumeProviderSession
    })
  ) {
    return null
  }
  return {
    worktreeId,
    // Recorded verbatim, including empty: recovery owns the `claude` fallback (see plan-recovery).
    agentCommand: launchConfig.agentCommand ?? '',
    agentArgs: launchConfig.agentArgs,
    agentEnv: launchConfig.agentEnv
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
