import { randomUUID } from 'node:crypto'
import { reserveBudgetInTransaction, type ReserveBudgetInput } from './dispatch-budget-reservation'
import { claimOriginInTransaction } from './dispatch-origin-claims'
import { nextUpdatedAt } from './ledger-cursor'
import { requireRow } from './rows'
import { SerializedRouterOverrideWriter } from './store-router-overrides'
import type { ProjectEventInsert } from './store-inputs'

/** The rule that exists to dispatch. Every other rule may spend its claim on at most one run. */
const DISPATCH_RULES: ReadonlySet<string> = new Set(['dispatch-task'])

/**
 * What a dispatch records before anything is spawned. `acceptance` is either the text or the
 * `{criteria, readonly}` object the dispatcher declares; the object form is also stored as
 * `acceptanceJson`, so the task keeps the structured criteria its runs are judged against.
 */
export type BeginAttemptRunInput = {
  /** The decision that produced this attempt; its id is also written into the run's `started` event. */
  decisionId: number
  taskId: string
  projectId: string
  goal: string
  acceptance?: string | { criteria: string[]; readonly: boolean }
  acceptanceJson?: string | null
  agent?: 'claude'
  agentCommand?: string | null
  agentArgs?: string | null
  /** The recipe's env as JSON text, or as a plain object to serialize. */
  agentEnv?: Record<string, string> | string
  /** The command the run is expected to start. Defaults to the `steward-begin:<runId>` sentinel. */
  launchCommand?: string
  cwd: string
  environmentId?: string
  worktreeId?: string
  /** The rejected run this attempt replaces. */
  attemptOf?: string | null
  /** `git rev-parse HEAD` at dispatch: the base the change set is judged against. */
  baseSha?: string | null
  /**
   * The day's budget this attempt is claimed against (M4 §9). Omitted means "no budget configured":
   * nothing is reserved and the gate is not consulted. Present means the claim is decided **inside
   * this transaction** — read what the day already holds, compare with both caps, insert the
   * reservation — so two dispatches racing for the last of a day cannot both read the same leftover.
   */
  budget?: ReserveBudgetInput
  /**
   * The external object this attempt works on (M4 §5.1). Present means the claim is decided
   * **inside this transaction**, beside the run: two processes that both saw "no task works on this
   * object" cannot both write one, and the loser's run rolls back with the refused claim. Omitted
   * means the attempt has no external identity (a message, a tick) and claims nothing.
   */
  originKey?: string
  /** Why this task exists (M5 §4.2): `'look-around'` for a look, omitted for everything else. */
  taskSource?: string
}

export { BudgetRefusedError } from './dispatch-budget-reservation'
export { OriginClaimTakenError } from './dispatch-origin-claims'
export type { ReserveBudgetInput } from './dispatch-budget-reservation'

/**
 * What a spawn commit learns about the launch that a dispatch already recorded (design §2.2 step 4).
 * Every field is what actually took effect, handed over verbatim.
 */
export type TakeoverLaunchFacts = {
  /** The daemon session the commit just started. */
  ptyId: string
  worktreeId: string
  /** The whole command line, which is also what recovery replays. */
  agentCommand: string
  agentArgs: string
  agentEnv: Record<string, string>
  launchCommand: string
}

/**
 * The dispatch half of the M3 write surface: the ledger write a dispatch makes before it spawns, the
 * pty write-back, the run lookups hook attribution needs, and the deduplicated project-event write
 * every escalation card goes through.
 *
 * `beginAttemptRun` is one transaction over the task, the run and the run's `started` event: a
 * dispatch that crashed between them would leave a run nobody can attribute (design §2.2 step 2).
 */
export abstract class SerializedRouterDispatchWriter extends SerializedRouterOverrideWriter {
  /**
   * A dispatch's ledger write, before anything is spawned: the task (created on its first attempt,
   * counted on every one), the run in `launching`, and a `started` event naming the decision.
   * `findRunByDecisionId` reads that event, which is how a crashed dispatch is found again
   * (design §3: "把 decisionId 写进 run 的 started 事件").
   */
  beginAttemptRun(input: BeginAttemptRunInput): { runId: string } {
    return this.runSerializedWrite(() => {
      const runId = randomUUID()
      const at = Date.now()
      this.checkRunAlignsWithDecision(input)
      if (input.originKey !== undefined) {
        // §5.1's cross-process claim: the write that decides it is this transaction's, so a refusal
        // takes the run down with it and a winner's run is the only one that exists.
        claimOriginInTransaction(this.db, {
          projectId: input.projectId,
          originKey: input.originKey,
          decisionId: input.decisionId,
          taskId: input.taskId,
          at
        })
      }
      if (input.budget !== undefined) {
        reserveBudgetInTransaction(this.db, {
          runId,
          projectId: input.projectId,
          at,
          budget: input.budget
        })
      }
      const acceptanceJson =
        input.acceptanceJson ??
        (typeof input.acceptance === 'object' && input.acceptance !== null
          ? JSON.stringify(input.acceptance)
          : null)
      const acceptanceText = typeof input.acceptance === 'string' ? input.acceptance : ''
      const task = this.db
        .prepare('SELECT projectId, attemptCount FROM steward_tasks WHERE id = ?')
        .get(input.taskId)
      if (task === undefined) {
        this.insertTask({
          id: input.taskId,
          projectId: input.projectId,
          goal: input.goal,
          acceptance: acceptanceText,
          attemptCount: 1,
          acceptanceJson,
          source: input.taskSource
        })
      } else {
        // The count comes from the row, never from a literal: a retry of a task something else has
        // already counted must not reset its budget.
        const projectId = String(task.projectId)
        if (projectId !== input.projectId) {
          throw new Error(
            `steward ledger task ${input.taskId} belongs to project ${projectId}, not ${input.projectId}`
          )
        }
        this.db
          .prepare('UPDATE steward_tasks SET attemptCount = ?, updatedAt = ? WHERE id = ?')
          .run(Number(task.attemptCount) + 1, nextUpdatedAt(this.db), input.taskId)
      }
      this.insertDispatchRun(input, runId, at)
      this.insertEvent({
        runId,
        kind: 'started',
        payload: JSON.stringify({ decisionId: input.decisionId }),
        at
      })
      return { runId }
    })
  }

  /**
   * The claim a dispatch is spending has to be the one it says: same project, and either it is the
   * dispatching rule or it has produced no run yet. A decision that already produced a run under
   * another rule means two dispatches raced on one claim, and the second run is one nobody asked for.
   *
   * There is deliberately no bare "the decision must exist" check: `beginAttemptRun` is the write a
   * dispatch makes, and a ledger that has no such decision yet has nothing to misalign. What must
   * never happen is a dispatch against a claim from another project, or a second run off one claim.
   */
  private checkRunAlignsWithDecision(input: BeginAttemptRunInput): void {
    const decision = this.db
      .prepare('SELECT projectId, rule FROM steward_decisions WHERE id = ?')
      .get(input.decisionId)
    if (decision === undefined) {
      return
    }
    const projectId = String(decision.projectId)
    if (projectId !== input.projectId) {
      throw new Error(
        `steward ledger decision ${input.decisionId} belongs to project ${projectId}, not ${input.projectId}`
      )
    }
    if (!DISPATCH_RULES.has(String(decision.rule)) && this.findRunByDecisionId(input.decisionId)) {
      throw new Error(
        `steward ledger decision ${input.decisionId} already produced a run and its rule ${String(decision.rule)} cannot dispatch another`
      )
    }
  }

  /**
   * Write one project-level event unless its `(projectId, dedupeKey)` is already there: one card per
   * thing, however often the router writes it. `dedupeKey: null` never collides, so an undeduped
   * event is written every time. Returns whether this call wrote a new row.
   */
  appendProjectEventOnce(input: Omit<ProjectEventInsert, 'at'> & { at?: number }): boolean {
    return this.runSerializedWrite(
      () => this.insertProjectEventOnce({ ...input, at: input.at ?? Date.now() }).inserted
    )
  }

  /**
   * Write back a dispatch's pty and move the run to `running`, in one conditional update: only a run
   * still `launching` with no pty recorded can be attached, so a second call — or a run someone
   * already stopped — is a miss, never an overwrite. No event: this records a fact, not a story.
   */
  attachLaunchPty(runId: string, ptyId: string): boolean {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          "UPDATE steward_runs SET pty_id = ?, state = 'running' WHERE id = ? AND state = 'launching' AND pty_id = ''"
        )
        .run(ptyId, runId)
      return Number(changes) === 1
    })
  }

  /**
   * The budget's fact source. `pty_id != ''` is "a terminal was actually attached": a run the
   * dispatch booked and never spent (the host deferred before anything spawned,
   * `rollbackUnstartedAttempt` ends it `failed` with no pty) spent nothing, and counting it would let
   * a host at its cap spend a project's whole daily budget on queued ticks that never ran.
   */
  countRunsSince(since: number, projectId?: string): number {
    this.assertOpen()
    const row =
      projectId === undefined
        ? this.db
            .prepare(
              "SELECT count(*) AS count FROM steward_runs WHERE startedAt >= ? AND pty_id != ''"
            )
            .get(since)
        : this.db
            .prepare(
              `SELECT count(*) AS count
                 FROM steward_runs r
                 JOIN steward_tasks t ON t.id = r.taskId
                WHERE r.startedAt >= ? AND t.projectId = ? AND r.pty_id != ''`
            )
            .get(since, projectId)
    return Number(row?.count ?? 0)
  }

  /**
   * Undo the attempt a dispatch booked and never spent: the run ends `failed` (nothing ran) and the
   * task's `attemptCount` goes back to where it was — one commit, so a task cannot lose an attempt to
   * a host that deferred, and cannot keep a failure nothing observed.
   *
   * `detail` is the caller's own account of why nothing ran — a deferral, a spawn that failed, a
   * terminal that could not be claimed. It is recorded verbatim: the run's history must say what
   * actually happened, not the one reason this method happens to know about.
   *
   * Only a run still `launching` with no terminal can be rolled back: once a terminal exists, the
   * process fact is real and this is not the way to undo it.
   */
  rollbackUnstartedAttempt(
    runId: string,
    detail: Record<string, unknown> = { reason: 'admission-deferred' }
  ): boolean {
    return this.runSerializedWrite(() => {
      const run = requireRow(
        this.db.prepare('SELECT taskId, state, pty_id FROM steward_runs WHERE id = ?').get(runId),
        `run ${runId}`
      )
      if (String(run.state) !== 'launching' || String(run.pty_id) !== '') {
        return false
      }
      const at = Date.now()
      this.db
        .prepare('UPDATE steward_runs SET state = ?, endedAt = ? WHERE id = ?')
        .run('failed', at, runId)
      this.insertEvent({
        runId,
        kind: 'failed',
        payload: JSON.stringify(detail),
        at
      })
      this.db
        .prepare(
          'UPDATE steward_tasks SET attemptCount = MAX(attemptCount - 1, 0), updatedAt = ? WHERE id = ?'
        )
        .run(nextUpdatedAt(this.db), String(run.taskId))
      // The attempt never spawned, so whatever it reserved is money never promised to a process.
      // Only an **unsettled** row is released: a settled one is money the sweep already counted as
      // spent (a reservation whose run may have worked must stay charged), and deleting it here
      // would un-spend it behind the budget's back.
      this.db
        .prepare('DELETE FROM steward_budget_reservations WHERE runId = ? AND settledAt IS NULL')
        .run(runId)
      return true
    })
  }

  /**
   * The takeover a spawn commit makes for a dispatch's already-recorded run (design §2.2 step 4).
   *
   * A dispatch writes its run before it spawns, so the recipe it can record up front is the one thing
   * it does not know yet: both the command line and the launch command carry the run id (the report
   * path it names), and the run id is allocated by that write. The row therefore starts with the
   * `steward-begin:<runId>` sentinel and no pty; this call is the launch itself claiming that row —
   * the real recipe, the pty and `running`, in one conditional update. "The launch command no longer
   * starts with `steward-begin:`" is therefore a durable fact meaning "taken over", which the
   * dispatch's tests and a future boot probe read.
   *
   * It moves the run to `running` in the same write, and not only because the process is live: the
   * write-back that follows can only attach a run that is still `launching` **with no pty**, so a
   * takeover that filled the pty and left the state behind would leave a live run that no later write
   * could ever move to `running`.
   *
   * The same predicate as `attachLaunchPty` (`launching` with no pty) is the whole concurrency story:
   * a second commit, or a run someone already ended, is a miss and never an overwrite. `taskId` is
   * deliberately not touched — `beginAttemptRun` already recorded the steward task, and re-deriving it
   * here is what would land the launch in a manual session.
   */
  takeoverLaunch(runId: string, facts: TakeoverLaunchFacts): boolean {
    if (facts.ptyId === '') {
      // No daemon session, no launch: an empty pty would leave the run `running` with no session to
      // judge alive, which is a shape the spawn commit never produces (it always names the session it
      // started). Refusing it loudly beats writing a row nothing can be checked against.
      throw new Error(`steward ledger refuses to take over run ${runId} without a pty`)
    }
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_runs
              SET pty_id = ?, state = 'running', worktree_id = ?, agent_command = ?, agent_args = ?,
                  agent_env = ?, launchCommand = ?
            WHERE id = ? AND state = 'launching' AND pty_id = ''`
        )
        .run(
          facts.ptyId,
          facts.worktreeId,
          facts.agentCommand,
          facts.agentArgs,
          JSON.stringify(facts.agentEnv),
          facts.launchCommand,
          runId
        )
      return Number(changes) === 1
    })
  }

  /** The run row a dispatch records before it spawns: `launching`, no pty, the recipe as given. */
  private insertDispatchRun(input: BeginAttemptRunInput, runId: string, at: number): void {
    const launchCommand = input.launchCommand ?? `steward-begin:${runId}`
    const agentEnv =
      typeof input.agentEnv === 'string' ? input.agentEnv : JSON.stringify(input.agentEnv ?? {})
    this.db
      .prepare(
        `INSERT INTO steward_runs
           (id, taskId, agent, agent_command, providerSessionId, launchCommand, cwd, environmentId,
            agent_args, agent_env, state, startedAt, endedAt, pty_id, worktree_id, attemptOf, baseSha)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'launching', ?, NULL, '', ?, ?, ?)`
      )
      .run(
        runId,
        input.taskId,
        input.agent ?? 'claude',
        input.agentCommand ?? input.agent ?? 'claude',
        launchCommand,
        input.cwd,
        input.environmentId ?? input.cwd,
        input.agentArgs ?? '',
        agentEnv,
        at,
        input.worktreeId ?? '',
        input.attemptOf ?? null,
        input.baseSha ?? null
      )
  }
}
