/**
 * The four read-only answers a paired client gets, projected by whitelist (M4 design §6.4, C-M4-18).
 *
 * Every field is copied by name: a row's `cwd`, `ptyId`, `worktreeId`, `triggerId`, `snapshotJson`,
 * `agentEnv` and `launchCommand` are never touched, so adding a column to the ledger cannot leak it
 * here. Identities go through `steward_remote_refs`: `projectId` (a path) becomes `projectRef`,
 * `originKey` (enumerable) becomes `originRef`, `decisionId` becomes `decisionRef`, and the only
 * internal id that crosses is the card's `targetId` — the answer has to name the card it answers.
 *
 * The incremental cursor is `updatedAt` (§6.4): read as `pointer > sinceAt`, never `at > sinceAt`.
 * The ledger rewrites rows in place (a pending decision becomes applied, a card becomes handled), so
 * a clock-based cursor would miss same-millisecond rewrites and anything after a clock step back.
 */
import type SyncDatabase from '../../sqlite/sync-database'
import type {
  StewardRemoteDecision,
  StewardRemoteOutcome,
  StewardRemoteProject,
  StewardRemoteReadArg,
  StewardRemoteReadResult,
  StewardRemoteSummary
} from '../../../shared/steward-remote-types'
import { evidencePassedFor } from '../outcomes/collect-outcome-facts'
import { outcomeStateOf, type OutcomeState } from '../../../shared/steward-outcome-projection'
import type {
  StewardProjectEventKind,
  StewardRunOutcomeKind,
  StewardRunView
} from '../../../shared/steward-view-types'
import { remoteRefFor } from '../ledger/store-remote-refs'
import { budgetBasisOfValue } from '../ledger/store-control-state'
import { unpricedEndedOf, type UnpricedLedger } from '../budget/unpriced-ended'
import { cursorOf, rowsAfter, sharedCursor } from './remote-window'

type ProjectRow = {
  id: string
  kind: string
  permissionLevel: string
  autoPausedUntil: number | null
  createdAt: number
  updatedAt: number
}

type DecisionRow = {
  id: number
  projectId: string
  stage: string
  rule: string
  verdictKind: string | null
  reason: string | null
  triggerJson: string | null
  updatedAt: number | null
  eventId: number | null
}

/**
 * The card a decision is answered through: the `decision-pending` project event keyed `decision:<id>`
 * (`runner-records.ts`'s `dedupeKeyOf`). The event row carries no decision id, so the dedupe key is
 * the link — spelled here exactly once, in the same one-function-per-fact file.
 */
function cardEventId(db: SyncDatabase, decisionId: number): number | null {
  const row = db
    .prepare(
      "SELECT id FROM steward_project_events WHERE dedupeKey = ? AND kind = 'decision-pending'"
    )
    .get(`decision:${String(decisionId)}`)
  return row === undefined ? null : Number(row.id)
}

/** The origin key a decision was judged for, read out of the recorded trigger, or null. */
function originKeyOf(triggerJson: string | null): string | null {
  if (triggerJson === null) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(triggerJson)
    if (typeof parsed !== 'object' || parsed === null || !('originKey' in parsed)) {
      return null
    }
    const key = (parsed as { originKey: unknown }).originKey
    return typeof key === 'string' && key !== '' ? key : null
  } catch {
    return null
  }
}

/**
 * What the summary asks of the ledger: §9's unpriced tally (the briefing's own rule over the same
 * two accessors) and §8.2's global pause, both through the store's own folds rather than a second
 * reading of the tables.
 */
export type RemoteSummaryLedger = UnpricedLedger & {
  globalPauseUntil(): number | null
}

export function remoteSummary(
  db: SyncDatabase,
  sinceAt: number,
  ledger: RemoteSummaryLedger
): StewardRemoteSummary & { ledgerMaxUpdatedAt: number } {
  const count = (sql: string): number => Number(db.prepare(sql).get()?.n ?? 0)
  const ledgerMaxUpdatedAt = Number(
    db.prepare("SELECT value FROM steward_cursor WHERE name = 'updatedAt'").get()?.value ?? sinceAt
  )
  // §9: the judging host records its basis in the ledger; this projection only repeats it through
  // the ledger's own fold, so a remote client and a local reader cannot disagree about it.
  const basisRow = db
    .prepare("SELECT value FROM steward_control_state WHERE key = 'budget-basis'")
    .get()
  return {
    ledgerMaxUpdatedAt,
    projects: count('SELECT COUNT(*) AS n FROM steward_projects'),
    openRuns: count(
      "SELECT COUNT(*) AS n FROM steward_runs WHERE state IN ('launching', 'running', 'recovering')"
    ),
    pendingDecisions: count("SELECT COUNT(*) AS n FROM steward_decisions WHERE stage = 'pending'"),
    pendingCards: count('SELECT COUNT(*) AS n FROM steward_project_events WHERE handledAt IS NULL'),
    // §9's unpriced tally is the briefing's own rule over the ledger's own accessors: this answer
    // repeats the count, and never re-derives what "settled at the estimate" means.
    unpricedEndedRuns: unpricedEndedOf(
      ledger,
      db
        .prepare('SELECT id, endedAt FROM steward_runs WHERE endedAt IS NOT NULL')
        .all()
        .map((row) => ({ id: String(row.id), endedAt: Number(row.endedAt) }))
    ),
    budgetBasis: budgetBasisOfValue(basisRow?.value),
    // §8.2: the raw figure the ledger holds — the client's own clock decides whether it is still on.
    globalPausedUntil: ledger.globalPauseUntil()
  }
}

/**
 * The path-free name a project crosses with (§6.4: no path-shaped strings). A project id is
 * `project:` + a workspace key (`repoId::absolutePath`, or a bare folder path), so the name is the
 * last `/` or `\` segment of the path part — enough for a person to tell projects apart, and nothing
 * the path-shape leak test flags. Null when the id has no non-empty segment to name.
 */
function projectDisplayNameOf(projectId: string): string | null {
  const withoutPrefix = projectId.startsWith('project:')
    ? projectId.slice('project:'.length)
    : projectId
  // The `repoId` separator is the first `::`, not the last one: a folder name may itself contain
  // `::`, and last-`::` would then name the row by the folder name's tail. A bare folder path has
  // no repoId in front of it at all, so an absolute path is never split.
  const isBarePath =
    withoutPrefix.startsWith('/') ||
    withoutPrefix.startsWith('\\') ||
    /^[A-Za-z]:[/\\]/.test(withoutPrefix)
  const separator = isBarePath ? -1 : withoutPrefix.indexOf('::')
  const scoped = separator === -1 ? withoutPrefix : withoutPrefix.slice(separator + 2)
  const segments = scoped.split(/[/\\]/).filter((segment) => segment !== '')
  return segments.at(-1) ?? null
}

export function remoteProjects(
  db: SyncDatabase,
  arg: StewardRemoteReadArg,
  now: number
): StewardRemoteReadResult<StewardRemoteProject> {
  const rows = db
    .prepare(
      'SELECT id, kind, permissionLevel, autoPausedUntil, createdAt, updatedAt FROM steward_projects ORDER BY createdAt, id'
    )
    .all()
    // v11: the row's own cursor. Before it, this borrowed `createdAt`, which never moves again — a
    // project whose permission was tightened was invisible to a client that had already read it.
    .map((row) => ({ ...row, updatedAt: Number(row.updatedAt) })) as ProjectRow[]
  const window = rowsAfter(rows, arg)
  return {
    ledgerMaxUpdatedAt: cursorOf(window.rows, arg.sinceAt ?? 0),
    rows: window.rows.map((row) => {
      const displayName = projectDisplayNameOf(String(row.id))
      return {
        projectRef: remoteRefFor(db, 'project', String(row.id), now),
        // Omitted rather than empty when the id names nothing: the client's own fallback is `projectRef`.
        ...(displayName === null ? {} : { displayName }),
        kind: String(row.kind) as StewardRemoteProject['kind'],
        permissionLevel: String(row.permissionLevel) as StewardRemoteProject['permissionLevel'],
        autoPaused: row.autoPausedUntil !== null && Number(row.autoPausedUntil) > now,
        createdAt: Number(row.createdAt)
      }
    })
  }
}

/**
 * Decisions, newest cursor first in the window. `targetId` is the card when one exists; a decision
 * that never produced a card (a `wait`) is not answerable, so it is not offered here — the remote
 * client's only use for a decision is to answer it.
 */
export function remoteDecisions(
  db: SyncDatabase,
  arg: StewardRemoteReadArg,
  now: number
): StewardRemoteReadResult<StewardRemoteDecision> {
  // The card link is decided in SQL, not after the window: a `wait` judgement writes no card and is
  // not answerable, so a window that spent its rows on cardless decisions would project to nothing
  // and leave an incremental reader's cursor stuck behind them.
  const rows = db
    .prepare(
      `SELECT d.id, d.projectId, d.stage, d.rule, d.verdictKind, d.reason, d.triggerJson, d.updatedAt
       FROM steward_decisions d
       WHERE EXISTS (
         SELECT 1 FROM steward_project_events e
         WHERE e.dedupeKey = 'decision:' || d.id AND e.kind = 'decision-pending'
       )
       ORDER BY d.id`
    )
    .all() as DecisionRow[]
  const window = rowsAfter(rows, arg)
  const projected: StewardRemoteDecision[] = []
  const delivered: DecisionRow[] = []
  for (const row of window.rows) {
    const eventId = cardEventId(db, Number(row.id))
    if (eventId === null) {
      continue
    }
    delivered.push(row)
    const originKey = originKeyOf(row.triggerJson)
    projected.push({
      decisionRef: remoteRefFor(db, 'decision', String(row.id), now),
      projectRef: remoteRefFor(db, 'project', String(row.projectId), now),
      targetId: `event:${String(eventId)}`,
      stage: row.stage === 'applied' ? 'applied' : 'pending',
      rule: row.rule,
      verdictKind: row.verdictKind ?? '',
      reason: row.reason ?? '',
      originRef:
        originKey === null
          ? null
          : remoteRefFor(db, 'origin', `${String(row.projectId)}\u0000${originKey}`, now),
      at: Number(row.updatedAt ?? 0)
    })
  }
  return { ledgerMaxUpdatedAt: cursorOf(delivered, arg.sinceAt ?? 0), rows: projected }
}

/**
 * 成果清单 for remote clients (§6.4): one row per task with a run, in the same five states the
 * desktop's section shows, plus a row per card. The state comes from the shared pure rule
 * (`outcomeStateOf`) over recorded facts only; the label is a fixed phrase per state — never the
 * worker's goal text, which is what a lockscreen would otherwise display. The phrases are protocol
 * fallback copy, written in English: a paired window words the states its build knows in its own
 * language and reads these labels only for states it cannot name itself.
 *
 * A card row additionally carries the card's kind, its answer handle and whether it names a run, so
 * the remote pane offers the same buttons the desktop does (see `StewardRemoteOutcome`). A kind with
 * no RPC answer — `launch-failed`, whose only answer is M2's IPC marker — is not in the list at all.
 *
 * The cursor for these rows is the task's own `updatedAt` (v11), not its runs': a task's row is
 * rewritten in place, so its runs' stamps answer a different question.
 */
const STATE_LABEL: Record<OutcomeState, string> = {
  accepted: 'Accepted',
  'awaiting-review': 'Awaiting your review',
  running: 'Running',
  retrying: 'Retrying',
  abandoned: 'Abandoned'
}

export function remoteOutcomes(
  db: SyncDatabase,
  arg: StewardRemoteReadArg,
  now: number
): StewardRemoteReadResult<StewardRemoteOutcome> {
  const taskRows = db
    .prepare(
      `SELECT t.id AS taskId, t.projectId, t.goal, t.attemptCount, t.state AS taskState,
              MAX(o.outcome) AS outcome,
              MAX(CASE WHEN e.kind = 'report' THEN 1 ELSE 0 END) AS hasReport,
              MAX(t.updatedAt) AS updatedAt
       FROM steward_tasks t
       JOIN steward_runs r ON r.taskId = t.id
       LEFT JOIN steward_run_outcomes o ON o.runId = r.id
       LEFT JOIN steward_events e ON e.runId = r.id
       GROUP BY t.id
       HAVING COUNT(r.id) > 0
       ORDER BY t.id`
    )
    .all()
  const cardRows = db
    .prepare(
      `SELECT id, projectId, kind, runId, handledAt, updatedAt FROM steward_project_events
       WHERE kind IN ('decision-pending', 'evidence-passed', 'budget-stop', 'stalled', 'progress-stalled', 'router-error', 'interrupted')
       ORDER BY id`
    )
    .all()
  const taskWindow = rowsAfter(taskRows, arg)
  const cardWindow = rowsAfter(cardRows, arg, (row) => row.handledAt === null)
  const rows: StewardRemoteOutcome[] = [
    ...taskWindow.rows.map((row) => {
      const outcome = outcomeKindOf(row.outcome)
      const state = outcomeStateOf({
        outcome,
        runState: runStateOf(row.taskState),
        hasReport: Number(row.hasReport) === 1,
        evidencePassed: evidencePassedFor(outcome),
        attempt: Number(row.attemptCount)
      })
      return {
        ref: `task-${String(row.taskId)}`,
        projectRef: remoteRefFor(db, 'project', String(row.projectId), now),
        kind: 'task' as const,
        state,
        label: STATE_LABEL[state],
        at: Number(row.updatedAt ?? 0)
      }
    }),
    ...cardWindow.rows.flatMap((row) => {
      // §6.4: a card crosses with what it takes to answer it — its kind (the desktop's own answer
      // table turns that into buttons), the handle the answer names, and whether it names a run.
      // The handle is the only internal id that crosses, on purpose: an answer is keyed on it.
      const cardKind = cardKindOf(row.kind)
      if (cardKind === null) {
        // Only the kinds in the query's list are read, so this is a row this build cannot name —
        // an answer built on a guessed kind would offer the wrong question, so the row stays out.
        return []
      }
      return [
        {
          ref: `card-${String(row.id)}`,
          projectRef: remoteRefFor(db, 'project', String(row.projectId), now),
          kind: 'card' as const,
          state: row.handledAt === null ? 'pending' : 'handled',
          label: row.handledAt === null ? 'Waiting for your answer' : 'Answered card',
          at: Number(row.updatedAt ?? 0),
          cardKind,
          targetId: `event:${String(row.id)}`,
          hasRun: row.runId !== null && row.runId !== undefined
        }
      ]
    })
  ]
  rows.sort((a, b) => a.at - b.at)
  return {
    ledgerMaxUpdatedAt: sharedCursor([taskWindow, cardWindow], arg.sinceAt ?? 0),
    rows
  }
}

const RUN_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'evidence-passed',
  'accepted',
  'rejected',
  'failed',
  'not-verified'
])

/** The card kinds a paired client may answer: every kind the router has an answer for. */
const CARD_KINDS: ReadonlySet<string> = new Set<StewardProjectEventKind>([
  'decision-pending',
  'evidence-passed',
  'budget-stop',
  'stalled',
  'progress-stalled',
  'router-error',
  'interrupted'
])

const RUN_STATES: ReadonlySet<string> = new Set([
  'launching',
  'running',
  'recovering',
  'needs-human',
  'finished',
  'failed',
  'abandoned'
])

/** A stored outcome as the shared rule's type, or null when the row holds something else. */
function outcomeKindOf(value: unknown): StewardRunOutcomeKind | null {
  return typeof value === 'string' && RUN_OUTCOME_KINDS.has(value)
    ? (value as StewardRunOutcomeKind)
    : null
}

/** A task row's state, narrowed to the view's own state type; anything unknown reads as null. */
function runStateOf(value: unknown): StewardRunView['state'] | null {
  return typeof value === 'string' && RUN_STATES.has(value)
    ? (value as StewardRunView['state'])
    : null
}

/** A card row's kind, or null when the row holds a kind this build does not answer. */
function cardKindOf(value: unknown): StewardProjectEventKind | null {
  return typeof value === 'string' && CARD_KINDS.has(value)
    ? (value as StewardProjectEventKind)
    : null
}
