import type {
  ProducedJson,
  RouterTrigger,
  StewardRunOutcome
} from '../../../shared/steward-m3-types'
import type { StewardProjectEvent } from '../ledger/types'
import { snapshotDigestOf } from '../../../shared/steward-m3-digest'
import { isPendingProjectEventKind } from '../../../shared/steward-view-types'
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import { OUTCOME_SUCCESSORS } from '../ledger/router-rows'
import { canonicalJson, type RouterSnapshot } from './rules'
import { serializeDecisionInputs } from './decision-inputs'
import { CURRENT_RULESET_VERSION } from './ruleset-versions'
import type {
  CardInput,
  CardKind,
  ClaimFacts,
  Conclusion,
  DeferralRecord,
  SubmitOutcome
} from './runner-context'
import { outcomeOf } from './runner-context'
import { isLookClaim } from './look-source'

/**
 * The writes one judgement leaves behind (design §2.4, §5): the conclusion a decision settles with,
 * the escalation card a person answers, and the failure path a thrown judgement takes. Every write is
 * deduplicated, and one run never grows a second pending card.
 */

/**
 * Record a conclusion. When it settles a run, the outcome and the decision go together — one commit,
 * `settleConclusion` — so a settled decision never carries the claim's placeholder instead of what was
 * judged: a redelivered trigger would answer `already-settled` and lose the rule and the snapshot.
 */
export function conclude(claim: ClaimFacts, conclusion: Conclusion): void {
  const { deps, decisionId, snapshot } = claim
  const record = recordOf(snapshot)
  // A step the outcome table refuses is not taken: the decision still settles, and the run keeps the
  // conclusion it already has (the one downgrade that exists belongs to a person's redo, not this loop).
  const outcome =
    conclusion.outcome !== undefined && canRecord(deps.store, conclusion.outcome)
      ? conclusion.outcome
      : undefined
  deps.store.settleConclusion({
    decisionId,
    ...(outcome === undefined ? {} : { outcome }),
    decision: {
      rule: conclusion.rule,
      verdictKind: conclusion.verdictKind,
      reason: conclusion.reason,
      producedJson: producedJsonOf(conclusion.produced, rewriteMarker(claim, conclusion)),
      snapshotJson: record.snapshotJson,
      snapshotDigest: record.snapshotDigest,
      // The version that judged, not a constant: a replay picks the rule table by this number.
      ruleVersion: CURRENT_RULESET_VERSION,
      // The inputs the judgement actually used, so `--verify` can rejudge instead of only rehash
      // (M4 C-M4-24). A judgement without a snapshot records neither — it is not rejudgeable.
      ...(snapshot === null
        ? {}
        : serializeDecisionInputs({ trigger: claim.trigger, draft: claim.draft }))
    }
  })
  // A conclusion the view shows — the narrative, the permission column — even when it wrote no card
  // of its own (a queue position, a budget stop): without this the pane waits for an unrelated
  // ledger change to learn the ledger moved (N-S3).
  emitStewardChanged('decision', claim.trigger.projectId)
}

/** Whether the ledger's one outcome table allows this move; a step the table refuses is not taken. */
function canRecord(store: LedgerStore, outcome: StewardRunOutcome): boolean {
  const current = store.getOutcome(outcome.runId)
  if (current === null) {
    return true
  }
  // The one downgrade that exists belongs to a person's "redo with feedback", never to this loop.
  if (current.outcome === 'evidence-passed' && outcome.outcome === 'rejected') {
    return false
  }
  return OUTCOME_SUCCESSORS[current.outcome].includes(outcome.outcome)
}

/**
 * The snapshot as the decision keeps it: the canonical copy whose digest the CLI recomputes. A
 * judgement whose snapshot could not be read at all records the empty one — and says so by digesting
 * exactly what it wrote, so `--verify` reports a mismatch instead of a false match.
 */
function recordOf(snapshot: RouterSnapshot | null): {
  snapshotJson: string
  snapshotDigest: string
} {
  const snapshotJson = snapshot === null ? '{}' : canonicalJson(snapshot)
  return { snapshotJson, snapshotDigest: snapshotDigestOf(snapshotJson) }
}

/**
 * `producedJson`, or null: a decision that produced nothing keeps no produced record.
 *
 * The rewrite marker rides here because `produced` is the only free-form column a decision has: when
 * an action replaced the rule table's verdict, the pre-rewrite answer must survive somewhere, or
 * `--verify` would read a legitimate rewrite as tampering (M4 C-M4-24).
 */
function producedJsonOf(
  produced: ProducedJson | DeferralRecord | null,
  ruleJudgement: { rule: string; kind: string } | undefined
): string | null {
  if (ruleJudgement === undefined) {
    return produced === null ? null : JSON.stringify(produced)
  }
  return JSON.stringify({ ...produced, actionRewrite: ruleJudgement })
}

/**
 * The rewrite marker for a conclusion, or undefined when the conclusion *is* the rule's verdict.
 *
 * Two sources, in order: what the action itself declared (`conclusion.ruleJudgement`, for a
 * conclusion that is about a run and therefore not the rule's own record), then the claim's
 * judgement, compared with the conclusion. Comparing rather than setting the marker at every rewrite
 * site means a new rewrite cannot forget it: a conclusion whose rule/kind differs from the judgement
 * it was reached under carries the marker by construction, and one that agrees carries none.
 */
function rewriteMarker(
  claim: ClaimFacts,
  conclusion: Conclusion
): { rule: string; kind: string } | undefined {
  if (conclusion.ruleJudgement !== undefined) {
    return conclusion.ruleJudgement
  }
  const judgement = claim.judgement
  if (judgement === undefined) {
    return undefined
  }
  return judgement.rule === conclusion.rule && judgement.kind === conclusion.verdictKind
    ? undefined
    : judgement
}

/**
 * Write one escalation card, at most once per dedupe key. The key is what makes one card for one
 * thing however often the loop is redelivered; a failure with neither a run nor a task falls back to
 * its project, so `failure-project:<id>` can never let two projects' failures swallow each other.
 *
 * A look's claim writes no card at all (M5 §4.8) — except the day's budget card, which is the
 * project's own question. The caller must then record a conclusion without `produced.escalation`.
 */
export function writeCard(claim: ClaimFacts, input: CardInput): number | null {
  const { deps, decisionId, trigger, draft, snapshot } = claim
  const taskId = input.taskId ?? (input.runId === null ? null : taskOfRun(deps.store, input.runId))
  if (input.kind !== 'budget-stop' && isLookClaim(claim, input.runId, taskId)) {
    return null
  }
  const now = snapshot?.now ?? Date.now()
  const baseKey = dedupeKeyOf(input, { decisionId, trigger, taskId, now })
  // A person answering a failure card answers *that* failure, not the next one: appending onto the
  // answered row would dedupe silently, leave the new failure unpending and keep the badge dark. So a
  // failure card's key gains a suffix once answered, and the next failure reads the whole family —
  // `failure:…`, `failure:…:<at>`, … — to find the newest question of it.
  //
  // Only a failure scans: its answers are the ones that open a new key, so it is the only kind whose
  // key is not enough to read the card back. Every other kind keeps one card per key (the day's
  // budget card, one stall per task) and does no extra read at all. The pattern is built once and
  // left unused for those kinds — a regex costs less than a second branch here.
  const reopened = reopenedKeyPattern(baseKey)
  const family =
    input.kind === 'router-error'
      ? deps.store
          .listProjectEvents(trigger.projectId)
          .filter(
            (candidate): candidate is StewardProjectEvent & { dedupeKey: string } =>
              candidate.dedupeKey === baseKey ||
              (candidate.dedupeKey !== null && reopened.test(candidate.dedupeKey))
          )
          .sort((left, right) => right.at - left.at || right.id - left.id)
      : []
  const latest = family[0]
  // An unanswered card in the family absorbs the repeat; an answered one never does — the new failure
  // opens the next key instead of landing silently on a row a person already put away. `handled` is
  // the ledger's own answer to "did a person answer this" (`isHandled(handledAt)`), and unlike
  // `handledAt` it is always on the row the store hands back.
  //
  // The next key is the decision's, not the clock's: a decision id is minted once per claim and only
  // grows, while a wall clock that steps back could hand the new failure the millisecond an answered
  // row already used — and the append would dedupe silently into the answered card. One decision id
  // is only ever settled once (`reconcile-unjudged` never replays a stalled claim), so a repeat cannot
  // land on a key it already answered; if replay is ever added, that assumption has to be revisited.
  const key =
    latest === undefined
      ? baseKey
      : latest.handled
        ? `${baseKey}:d${String(decisionId)}`
        : latest.dedupeKey
  const plan = input.plan ?? draft
  deps.store.appendProjectEventOnce({
    projectId: trigger.projectId,
    kind: input.kind,
    dedupeKey: key,
    payload: JSON.stringify({
      detail: input.detail,
      // The decision that wrote the card: the durable back-link a later answer needs to resolve
      // which judgement it is answering (the IM write-back walks it back to the message).
      decisionId,
      ...(plan === null ? {} : { plan })
    }),
    runId: input.runId,
    taskId
  })
  const event = deps.store
    .listProjectEvents(trigger.projectId)
    .find((candidate) => candidate.dedupeKey === key)
  if (event === undefined) {
    throw new Error(`steward router wrote the card ${key} and cannot read it back`)
  }
  // A card is a judgement, not a run: the view listens for the write so a card appears without
  // waiting for the next run or project event (design §6.1).
  emitStewardChanged('decision', trigger.projectId)
  return event.id
}

/** The task of a run, so a card written about a run whose task row is gone still has its subject. */
function taskOfRun(store: LedgerStore, runId: string): string | null {
  return store.getRun(runId)?.taskId ?? null
}

/** One card per thing: the keys the design fixes for each kind (design §2.4). */
function dedupeKeyOf(
  input: CardInput,
  where: { decisionId: number; trigger: RouterTrigger; taskId: string | null; now: number }
): string {
  const kind: CardKind = input.kind
  switch (kind) {
    case 'decision-pending':
      return `decision:${String(where.decisionId)}`
    case 'evidence-passed':
      return `evidence:${input.runId ?? String(where.decisionId)}`
    case 'interrupted':
      return `interrupted:${input.runId ?? String(where.decisionId)}`
    case 'budget-stop':
      return `budget:${where.trigger.projectId}:${dayKey(where.now)}`
    case 'router-error':
      return cardKeyForFailure(input.runId, where.taskId, where.trigger.projectId)
    case 'stalled':
      // One stall card per task, not per run: a task that stalls across two attempts is one question
      // (design §2.4), and the second attempt's stall must not ask it again.
      return `stall:${input.taskId ?? String(where.decisionId)}`
    case 'progress-stalled':
      // The progress watchdog writes its alert with this same key (`progress-watchdog.ts`'s
      // `progressCardKey`), so a rule-raised one merges into the watchdog's instead of asking twice.
      return `progress-stalled:${input.runId ?? String(where.decisionId)}`
  }
}

/**
 * A failure card is about its run; without one it is about a task, and without either it is about the
 * project — never about the decision, because a tick mints a new decision every minute and a card per
 * tick would make the badge climb with nothing new to say. The decision row itself is not deduped:
 * its `triggerId` is what keeps the claim idempotent, and its snapshot is the empty `'{}'`. The
 * task-id segment is encoded rather than flattened: task ids are `window:<path>:<line>:<column>`,
 * and a bare one would read as `:7:3` inside the key (and, worse, make one task's key a colon
 * prefix of another's).
 *
 * `writeCard` appends the decision id when this key belongs to a card a person already answered: a
 * repeat on an unanswered card keeps the first wording — the decision carries each reason.
 */
function cardKeyForFailure(runId: string | null, taskId: string | null, projectId: string): string {
  // Every segment is encoded: a run id, task id or project id may contain `:`, and an unencoded one
  // would make one card's key a colon prefix of another's (`window:a:1:2` vs `window:a:1:2:3`), so
  // the reopened-key match below would fold two tasks into one card.
  if (runId !== null) {
    return `failure:${encodeURIComponent(runId)}`
  }
  return taskId === null
    ? `failure-project:${encodeURIComponent(projectId)}`
    : `failure-task:${encodeURIComponent(taskId)}`
}

/** `^<baseKey>:d<decisionId>$`, with the base key escaped so its own metacharacters stay literal. */
function reopenedKeyPattern(baseKey: string): RegExp {
  return new RegExp(`^${baseKey.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}:d\\d+$`)
}

/** The day a budget card belongs to, in the operator's own time.
 */
function dayKey(at: number): string {
  const date = new Date(at)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear())}-${month}-${day}`
}

/**
 * Escalate a failed judgement or action. One card per run is the rule, so a run that already owns a
 * card gets none; a run that ended `failed` with nothing to show for it gets its conclusion recorded
 * instead of a second card.
 */
export function failClaim(
  claim: ClaimFacts,
  detail: string,
  runId: string | null,
  taskId: string | null,
  options: { writeCard?: boolean } = {}
): SubmitOutcome {
  const run = runId === null ? null : claim.deps.store.getRun(runId)
  // `runId !== null` restates what `run !== null` already means; the compiler cannot see it.
  const owned =
    run !== null && runId !== null && (run.state === 'needs-human' || ownsCard(claim, runId))
  const endedFailed = run !== null && run.state === 'failed'
  const outcome = endedFailed && !owned ? outcomeOf(run, 'failed', 'auto', detail) : undefined
  const card =
    owned || endedFailed || options.writeCard === false
      ? null
      : writeCard(claim, { kind: 'router-error', taskId, runId, detail })
  conclude(claim, {
    rule: 'escalate-ambiguous',
    verdictKind: 'escalate',
    reason: detail,
    produced: card === null ? null : { escalation: { projectEventId: card, kind: 'router-error' } },
    ...(outcome === undefined ? {} : { outcome })
  })
  return {
    handled: true,
    decisionId: claim.decisionId,
    rule: 'escalate-ambiguous',
    stage: 'applied'
  }
}

/** Whether the run already has a card a person has not answered: one card per run, however written. */
function ownsCard(claim: ClaimFacts, runId: string): boolean {
  return claim.deps.store
    .listProjectEvents(claim.trigger.projectId)
    .some((event) => event.runId === runId && isPendingProjectEventKind(event.kind))
}
