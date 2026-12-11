/**
 * The router's shared vocabulary: the rule and action enums, the four trigger shapes and the rows
 * the router reads back. They live in `shared` for the same reason the view types do — main, the CLI
 * and the renderer must read one contract, and the enums are code (design §2.1: `rule` is an enum,
 * and the ledger refuses a value outside it), so they cannot be a prose list in the design doc.
 *
 * Every enum here is also the runtime guard's source: a set built from the union, so adding a member
 * to the type without adding it to the guard — or the other way round — is a type error.
 */

/**
 * The rules, in the order `evaluate` tries them (design §5). `wait` is the fallback.
 * `external-task` is M4's eighth rule (design §5, C-M4-15): it judges events that arrived from
 * outside the project (a GitHub item, an IM message) and is deliberately not folded into
 * `dispatch-task` — its preconditions (no work in flight for the same object, the source's own
 * switch) have nothing to do with that rule's.
 */
export type RouterRule =
  | 'dispatch-task'
  | 'retry-run'
  | 'escalate-ambiguous'
  | 'accept-report'
  | 'budget-stop'
  | 'admission-deferred'
  | 'external-task'
  | 'wait'

/** The seven things a person can answer on a card (design §2.4); each has a real consumer. */
export type HumanAction =
  | 'approve-dispatch-once'
  | 'reject-dispatch'
  | 'accept-output'
  | 'redo-output'
  | 'acknowledge'
  | 'retry-once'
  | 'stop-run'

/** What the router concluded. Kept apart from `RouterRule`: one rule can end in different verdicts. */
export type RouterVerdictKind =
  | 'dispatch'
  | 'accept'
  | 'retry'
  | 'escalate'
  | 'budget'
  | 'defer'
  | 'wait'

const ROUTER_RULES: ReadonlySet<string> = new Set<RouterRule>([
  'dispatch-task',
  'retry-run',
  'escalate-ambiguous',
  'accept-report',
  'budget-stop',
  'admission-deferred',
  'external-task',
  'wait'
])

const HUMAN_ACTIONS: ReadonlySet<string> = new Set<HumanAction>([
  'approve-dispatch-once',
  'reject-dispatch',
  'accept-output',
  'redo-output',
  'acknowledge',
  'retry-once',
  'stop-run'
])

const ROUTER_VERDICT_KINDS: ReadonlySet<string> = new Set<RouterVerdictKind>([
  'dispatch',
  'accept',
  'retry',
  'escalate',
  'budget',
  'defer',
  'wait'
])

/** True for a rule the ledger can store and `evaluate` can apply; false for anything else. */
export function isStewardRouterRule(value: unknown): value is RouterRule {
  return typeof value === 'string' && ROUTER_RULES.has(value)
}

/** True for an answer a card can send; false for anything else. */
export function isStewardHumanAction(value: unknown): value is HumanAction {
  return typeof value === 'string' && HUMAN_ACTIONS.has(value)
}

/** True for a verdict kind this build can read back off a decision row. */
export function isStewardRouterVerdictKind(value: unknown): value is RouterVerdictKind {
  return typeof value === 'string' && ROUTER_VERDICT_KINDS.has(value)
}

/**
 * What woke the router. Each `id` is a stable key the ledger dedupes on, so a redelivered trigger
 * settles the decision it already claimed instead of dispatching a second time (design §5, R18):
 * `message` and `human-action` ids come from the caller, `tick` is `tick:<projectId>:<epochMinute>`,
 * and `run-ended` is `run:<runId>:<ptyId>:<exit:code|cause:cause>` — an exit event
 * carries no time field, so the PTY identity is the stable key.
 */
/** The external source M5's look rides on (design §4.1): a fourth source beside github/im/schedule. */
export const LOOK_AROUND_SOURCE = 'look-around' as const

export type RouterTrigger =
  | { kind: 'message'; id: string; projectId: string; text: string }
  | {
      kind: 'run-ended'
      id: string
      projectId: string
      runId: string
      cause: string | null
      exitCode: number | null
    }
  | {
      kind: 'human-action'
      id: string
      projectId: string
      action: HumanAction
      targetId: string
      decisionId?: number
    }
  | { kind: 'tick'; id: string; projectId: string; now: number }
  | {
      kind: 'external'
      /** Globally unique, minted per event: see design §5.1 for the naming. */
      id: string
      projectId: string
      source: 'github' | 'im' | 'schedule' | typeof LOOK_AROUND_SOURCE
      /** One sentence for the card and the briefing; never the raw payload. */
      summary: string
      /** A pointer to the raw payload, which never crosses IPC. */
      rawRef: { source: string; externalId: string }
      /** Only a schedule names one; GitHub and IM leave it to the drafted plan (C-M4-10). */
      plannedAt: number | null
      /** The object's identity: dedupe and "in flight for this object" both key on it (§5.1). */
      originKey: string
    }

/** One acceptance command the run executed through `orca steward verify`, with its real exit code. */
export type CommandEvent = { id: string; command: string; exitCode: number }

/** The report a worker writes to `<worktree>/.orca/steward/reports/<runId>.json` (design §2.3). */
export type WorkerReport = {
  summary: string
  commands: { command: string; exitCode: number }[]
  risks: string
}

/**
 * The report file as the worker writes it, before validation: `runId` is what ties it to the run the
 * evidence is collected for (a file naming another run is treated as missing). Read by main when the
 * run ends; the CLI writes it into the prompt, so both sides share the one key.
 */
export type WorkerReportFile = WorkerReport & { runId: string }

/**
 * The report's `risks` as the judge reads it: the declared string, or the list an agent reaches for
 * when a plural key is all the prompt shows it — joined so every risk the worker named survives. A
 * value that is neither is no text at all, and a report without readable risks text is no report.
 */
function risksAsText(value: unknown): string | null {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.join('\n')
  }
  return null
}

/** A report file's parsed value when it has the whole declared shape; null for anything else. */
export function parseWorkerReportFile(value: unknown): WorkerReportFile | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const file = value as Record<string, unknown>
  const commands = file.commands
  const risks = risksAsText(file.risks)
  if (
    typeof file.runId !== 'string' ||
    typeof file.summary !== 'string' ||
    risks === null ||
    !Array.isArray(commands) ||
    !commands.every(
      (entry: unknown) =>
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).command === 'string' &&
        Number.isInteger((entry as Record<string, unknown>).exitCode)
    )
  ) {
    return null
  }
  return {
    runId: file.runId,
    summary: file.summary,
    commands: commands as { command: string; exitCode: number }[],
    risks
  }
}

/** The independent read-only acceptance session's structured answer; every criterion must be met. */
export type AcceptanceConclusion = {
  verdict: 'accept' | 'reject'
  criteria: { criterion: string; met: boolean; evidenceRef: string | null }[]
}

/**
 * The business conclusion about a run, apart from the process fact `steward_runs.state`. Only
 * `accepted` means "done"; `rejected` is not terminal (a retried attempt moves it forward), while
 * `accepted` / `failed` / `not-verified` are.
 */
export type StewardRunOutcome = {
  runId: string
  taskId: string
  outcome: 'evidence-passed' | 'accepted' | 'rejected' | 'failed' | 'not-verified'
  evidenceJson: string
  decidedBy: string
  at: number
}

/** What the trigger carried, copied into the decision so a replay needs no other row. */
export type DecisionInput = { message: string; runIds: string[]; taskIds: string[] }

/**
 * What the verdict actually did, written only once the action landed. Everything about one dispatch
 * lives inside `dispatch`, permission included: it describes that dispatch, like its run, task,
 * agent and worktree. The facts the design says a person must see (§8-6 「实际生效的权限」) are typed
 * here so the CLI prints them verbatim instead of treating them as recorded text.
 */
export type ProducedJson = {
  dispatch?: {
    runId: string
    taskId: string
    goal: string
    readonly: boolean
    agent: 'claude'
    worktreeId: string
    /** The permission the dispatch asked for and the one read back from real argv (design §2.2 step 5). */
    permission: {
      requested: 'standard' | 'restricted'
      effective: 'default' | 'acceptEdits' | 'full-access' | 'unknown'
      /** `false` is the honest value: the argv flag is best effort, not a security boundary. */
      enforced: false
    }
    /**
     * What the dispatch asked the worker to satisfy (design §2.3). `criteria` is recorded prompt
     * text, so the CLI masks it; `readonly` is the same fact `readonly` above carries and stays.
     */
    acceptance?: { criteria: string[]; readonly: boolean }
    /**
     * The rejected run this attempt replaces (design §2.2), null for a task's first attempt. Recorded
     * with the dispatch because it describes it — the run row carries the same fact, and a replay
     * that reads only decisions must be able to see the chain.
     */
    attemptOf?: string | null
  }
  escalation?: { projectEventId: number; kind: string }
  outcome?: string
  /**
   * The task a decision was about when it produced no dispatch — an escalation that hands a queued
   * dispatch to a person, most of all.
   */
  taskId?: string
  /**
   * The queue position this hand-off took out of the queue. Separate from `taskId` on purpose: saying
   * which task a card is about is not the same as claiming the router should stop retrying it.
   */
  consumedQueue?: string
  /** The person's "approve this once" overrode a veto for this one judgement (design §2.4). */
  overrideBypassed?: boolean
  /**
   * The external object a dispatch came from (M4 §5.1, C-M4-15): the task card and its PR link back
   * to the event, and the dispatch records which object it took a claim on.
   */
  origin?: { source: string; externalId: string }
  /**
   * The event merged into a task that already works its object (§5.1): no dispatch happened, and the
   * decision names the object it joined so `--verify` and the replay can see why nothing ran.
   */
  merged?: { originKey: string; taskId: string | null }
  /**
   * When a deferral is next eligible (`DeferralRecord`), and the run the queued attempt replaces.
   * The ledger stores both shapes in the same column, and `--verify` reads `retryAt` as the evidence
   * a deferred rewrite really left a queue position.
   */
  retryAt?: number | null
  attemptOf?: string | null
  /**
   * What the rule table concluded **before** an action replaced it (M4 design C-M4-24). A deferred
   * dispatch is recorded as `admission-deferred`, a report nobody could judge as `escalate-ambiguous`;
   * `--verify` rejudges the rule and compares against this, not against the rewritten conclusion.
   */
  actionRewrite?: { rule: string; kind: string }
}

/**
 * One router judgement. `pending` means "claimed, not settled yet" — the claim is written before
 * `evaluate` runs, so a crash leaves a claim to resume rather than a second dispatch (design §2.1).
 * `snapshotJson` is the immutable copy of the decision's input, not a hash of it: `--verify`
 * recomputes the digest from the copy, so later changes to the entities cannot rewrite history.
 * `snapshotDigest` is `sha256` hex of that exact string (`snapshotDigestOf`).
 */
export type StewardDecision = {
  id: number
  at: number
  projectId: string
  taskId: string | null
  runId: string | null
  triggerId: string
  stage: 'pending' | 'applied'
  rule: RouterRule
  verdict: { kind: RouterVerdictKind; reason: string }
  input: DecisionInput
  produced: ProducedJson | null
  snapshotJson: string
  /**
   * Computed by `snapshotDigestOf` in `src/shared/steward-m3-digest.ts` — the Task 6 settle path
   * must import it, so the recorded digest and the CLI's recomputation are one function.
   */
  snapshotDigest: string
  ruleVersion: number
  /** The trigger as judged (v9). `null` on a row written before v9: not rejudgeable. */
  triggerJson: string | null
  /** The plan as judged, or the string `'null'` (v9). `null` on a pre-v9 row. */
  draftJson: string | null
  /** `sha256` of `draftJson` (v9). `null` on a pre-v9 row. */
  draftDigest: string | null
}
