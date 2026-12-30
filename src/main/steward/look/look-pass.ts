import { LOOK_AROUND_SOURCE, type RouterTrigger } from '../../../shared/steward-m3-types'
import type { StewardLookAroundSettings } from '../../../shared/steward-settings-types'
import { emitStewardChanged } from '../ledger/change-notifier'
import type { LedgerStore } from '../ledger/store'
import { IN_FLIGHT_RUN_STATES, TERMINAL_RUN_STATES } from '../ledger/run-states'
import type { StewardRunSummary } from '../ledger/types'
import { STALLED_CLAIM_MINUTES } from '../router/reconcile-unjudged'
import { admitEvent } from '../triggers/admission'
import { thisBuildPrerequisites } from '../triggers/build-capabilities'
import type { AvailablePrerequisites } from '../triggers/trigger-model'
import type { StopAdmission } from '../watchdog/stop-and-settle'
import { watchdogOf } from '../watchdog/watchdog-facts'
import { act } from '../watchdog/watchdog-scan'
import { startOfLocalDay, lookDueOf, lookOriginKeyOf } from './look-schedule'
import {
  lookRanAnything,
  lookTimeoutDetail,
  lookTimeoutNote,
  lookAwakeCapMinutesOf,
  pastStallMargin,
  pausedNoteText,
  reportStalledStop
} from './look-stall'

/**
 * The look pass (M5 §4.4–§4.7): one minute tick that spends a project's day slot, bounds the run it
 * started, and judges how the last one ended. It owns three things nothing else writes: the look
 * trigger, the `look-timeout` note, and the failure streak (through `recordLookClassification`'s
 * latch — the classifier here decides *what* a run's ending was, the store decides *whether* it
 * counts).
 */

/** The tick's period, the same minute the stall scan runs on. */
export const LOOK_SCAN_INTERVAL_MS = 60_000
/** The bounded run scan (§4.6): looks are at most one a day, so the recent window is enough. */
const LOOK_RUN_SCAN_LIMIT = 100
/** The one sentence a look trigger carries onto the card and the briefing. */
const LOOK_SUMMARY = 'the daily read-only look'

export type LookPassInput = {
  store: LedgerStore
  /**
   * The profile's look block, read afresh on every pass (M5 §4.4). Absent means the feature is off
   * for this host — the same per-block reader shape the budget and GitHub blocks use.
   */
  settings: () => StewardLookAroundSettings | null | undefined
  now: () => number
  /** Awake milliseconds between a wall timestamp and now (M4 §8.1): sleep is not the run's time. */
  awakeSince: (wall: number) => number
  /** The runtime's stop, answering whether the host proved the process died. */
  stopRun: (runId: string) => Promise<StopAdmission>
  /** The router's own submission, serialized there; this pass only mints the trigger. */
  submit: (trigger: RouterTrigger) => Promise<unknown>
  /** This build's guarantees (C-M4-21); a missing one records the event and refuses it. */
  capabilities?: () => AvailablePrerequisites
  /** Whether the machine is really awake (M4 §8.1): a dark wake spends no slot. */
  settled?: () => boolean
}

/** What one pass did, for the caller's log and the tests' assertions. */
export type LookPassSummary = {
  /** Origin keys whose trigger was recorded and handed to the router. */
  fired: string[]
  /** Runs the awake cap stopped this pass. */
  stopped: string[]
  /** The run a project's classifier judged this pass, and what it answered. */
  classified: { runId: string; outcome: 'counted' | 'cleared' | 'already' }[]
  /** Open suggestions expired this pass. */
  expired: number
}

/**
 * One pass, in the design's order: the awake cap, then the day's scheduling, then the terminal
 * classifier, then the suggestion expiry. The cap runs first because a run it stops becomes a
 * terminal run the classifier can judge in this same pass (brief ④: a timed-out look counts once).
 */
export async function runLookPassOnce(input: LookPassInput): Promise<LookPassSummary> {
  const { store } = input
  const now = input.now()
  const summary: LookPassSummary = { fired: [], stopped: [], classified: [], expired: 0 }
  // Read once per pass: the cap the profile asks for bounds every stop below (M5 §4.5, clamped).
  const settings = input.settings()
  const capMinutes = lookAwakeCapMinutesOf(settings)
  // One slot a day, or four six-hour slots; anything else the profile holds reads as the default.
  const cadence = settings?.cadence === 'hourly6' ? 'hourly6' : 'daily'
  const lookTaskIds = lookTaskIdsOf(store)
  const projects = store.listProjects()

  // §4.1 hygiene: a slot whose handoff never resolved before today is closed as expired, not
  // replayed — a stale `delivery-pending` row otherwise claims a handoff is still on its way.
  store.expireStaleDeliveries(LOOK_AROUND_SOURCE, startOfLocalDay(now))

  // ③ The awake cap, before anything decides the day: a paused feature still has a live run to
  // bound, and `watchdogOf` makes this and the stall watchdog share one kill per run (§4.5).
  for (const run of store.listRuns({ limit: LOOK_RUN_SCAN_LIMIT })) {
    if (!lookTaskIds.has(run.taskId) || !IN_FLIGHT_RUN_STATES.has(run.state)) {
      continue
    }
    // `launching` has its own death handling (launch failure/reclaim); the cap bounds a process.
    if (run.state !== 'running' && run.state !== 'recovering') {
      continue
    }
    if (watchdogOf(store, run.id) !== null) {
      // A stop already happened, or is still in flight: never a second one. But a look this far
      // past the margin that still has not ended is the same permanent stall the card exists for —
      // the kept record is exactly what makes later passes skip the stop, so the report has to
      // happen here or an exit that never comes stays silent.
      if (pastStallMargin(input, run, capMinutes)) {
        reportStalledStop(store, run, now, capMinutes)
      }
      continue
    }
    if (input.awakeSince(run.startedAt) <= capMinutes * 60_000) {
      continue
    }
    const silent = !lookRanAnything(store, run.id)
    const outcome = await act(
      { store, now, awakeSince: input.awakeSince, stopRun: input.stopRun, submit: input.submit },
      run,
      'look-timeout',
      lookTimeoutDetail(capMinutes, silent),
      lookTimeoutNote(run, capMinutes, silent),
      // The note is skipped whenever the run's own exit settles first (the usual shape on a wrapped
      // pty), so the termination record has to carry the fact as well or the diagnosis never lands.
      silent ? { noCommandsAtStop: true } : undefined
    )
    // A stop that keeps failing to conclude past the margin is a permanent stall, not a transient
    // refusal: the run stays in flight, the day slot never frees, and nothing else will move it —
    // so the pass asks a person, once (§4.8's system-card class).
    if (
      outcome.kind !== 'settled-failed' &&
      outcome.kind !== 'already-ended' &&
      pastStallMargin(input, run, capMinutes)
    ) {
      reportStalledStop(store, run, now, capMinutes)
    }
    summary.stopped.push(run.id)
  }

  // Read after the cap: a run stopped above is terminal now, and the day/classifier steps want that.
  const runs = store.listRuns({ limit: LOOK_RUN_SCAN_LIMIT })
  const lookRuns = runs.filter((run) => lookTaskIds.has(run.taskId))
  const midnight = startOfLocalDay(now)
  const enabled = settings?.enabled === true
  const globallyPaused = store.isGloballyPaused(midnight)

  // ② The day slot. The trigger row is the dedupe: the same origin key records once, and only a
  // fresh row is handed to the router — a redelivered pass changes nothing (§4.1).
  for (const project of projects) {
    if (input.settled?.() === false) {
      break
    }
    const state = store.getLookState(project.id)
    const due = lookDueOf({
      now,
      enabled,
      cadence,
      paused: globallyPaused || store.isProjectAutoPaused(project.id, now),
      pausedAt: state?.pausedAt ?? null,
      lastLookAt: state?.lastLookAt ?? null,
      inFlight: lookRuns.some(
        (run) => run.projectId === project.id && IN_FLIGHT_RUN_STATES.has(run.state)
      )
    })
    if (!due) {
      continue
    }
    const originKey = lookOriginKeyOf(project.id, now, cadence)
    const admitted = admitEvent({
      projectKnown: true,
      senderAllowed: true,
      chatEventsThisMinute: 0,
      messageBytes: null, // Q-M5-7: a source with no user text has no length to bound
      available: (input.capabilities ?? thisBuildPrerequisites)(),
      // Merging is the router's own decision: its snapshot reads the origin claims.
      inFlightTaskId: null
    })
    if (admitted.state.kind !== 'accepted') {
      store.recordTrigger({
        id: originKey,
        projectId: project.id,
        source: LOOK_AROUND_SOURCE,
        externalId: originKey,
        originKey,
        summary: LOOK_SUMMARY,
        state: admitted.state,
        at: now
      })
      continue
    }
    // IM's delivery rule (§4.1's dedupe, same contract): the row is durably recorded *pending* and
    // only a resolved handoff turns it `accepted`. A crash or a throwing submit between the write
    // and the router's claim leaves a `delivery-pending` row the next pass redelivers — recording
    // `accepted` up front burned the day silently (final review F3).
    const recorded = store.recordTrigger({
      id: originKey,
      projectId: project.id,
      source: LOOK_AROUND_SOURCE,
      externalId: originKey,
      originKey,
      summary: LOOK_SUMMARY,
      state: { kind: 'delivery-pending' },
      at: now
    })
    if (!recorded.recorded && recorded.state !== 'delivery-pending') {
      continue
    }
    summary.fired.push(originKey)
    await input.submit(lookTriggerOf(project.id, originKey))
    store.markTriggerDelivered(originKey)
  }

  // A day slot is spent at the run's own start, not at its end (§4.4): a look that fails still used
  // the day; the failure shows in the streak, not in a second look.
  for (const run of lookRuns) {
    if (run.startedAt >= midnight) {
      store.noteLookRun(run.projectId, run.startedAt)
    }
  }

  // ④ The terminal classifier: one run per pass, oldest first, the settlement barrier in front of
  // it (§4.6) — a run whose acceptance has not landed yet is not a failure.
  for (const run of lookRuns
    .filter((candidate) => TERMINAL_RUN_STATES.has(candidate.state))
    .toSorted(
      (left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id)
    )) {
    const state = store.getLookState(run.projectId)
    if (judgedAlready(store, run, state?.lastClassifiedRunId ?? null)) {
      continue
    }
    if (isExemptEnding(store, run.id)) {
      // A deferral the router itself recorded (host at its cap, admission deferred): nothing ran,
      // so nothing counts — and never moving the latch keeps the order for the runs that did. It is
      // tested ahead of the barrier because such a run never owes a settlement row at all, and the
      // barrier's wait would otherwise park every younger run behind it forever.
      continue
    }
    if (barrierHolds(store, run, now)) {
      // Younger runs wait behind the older one: the latch is a single slot, and judging out of
      // order would let an older run be counted twice once its barrier clears.
      break
    }
    const result = store.recordLookClassification({
      projectId: run.projectId,
      runId: run.id,
      now,
      failure: !clearedEnding(store, run.id)
    })
    summary.classified.push({ runId: run.id, outcome: result.outcome })
    break
  }

  // The pause a streak earns is a note, not a card (§4.7): dedupe keyed by the pause generation, so
  // a re-open and a second run of ten failures each earn their own note, one each.
  for (const project of projects) {
    const state = store.getLookState(project.id)
    if (state?.pausedAt == null) {
      continue
    }
    const wrote = store.appendProjectEventOnce({
      projectId: project.id,
      kind: 'note',
      dedupeKey: `look-paused:${String(state.pausedAt)}`,
      payload: JSON.stringify({
        reason: state.pausedReason,
        streak: state.failureStreak,
        pausedAt: state.pausedAt,
        text: pausedNoteText(state.failureStreak, state.pausedReason)
      }),
      at: now
    })
    if (wrote) {
      // The view never polls: without this push the pause stays invisible to a person until some
      // other change happens to move the page.
      emitStewardChanged('project', project.id)
    }
  }

  // ⑤ Expiry runs every pass, whatever the settings say: an expired suggestion is cleanup, and a
  // feature turned off must not leave stale rows open for ever.
  summary.expired = store.expireSuggestions(now)
  return summary
}

/** The minute timer around `runLookPassOnce`; the returned function stops it. */
export function startLookScan(input: LookPassInput): () => void {
  // A pass now waits on the host for every run it stops (§4.9), so ticks can overtake the work they
  // started. An overlapping pass would ask the host to kill the same process a second time and push
  // the day's slot and the classifier behind itself, so one pass runs at a time.
  let running = false
  const pass = (): void => {
    if (running) {
      return
    }
    running = true
    void runLookPassOnce(input)
      .catch((error: unknown) => {
        // A closed ledger throws here; the next minute re-reads the same state, so nothing is lost.
        console.error('[steward] a look pass failed:', error)
      })
      .finally(() => {
        running = false
      })
  }
  pass()
  const handle = setInterval(pass, LOOK_SCAN_INTERVAL_MS)
  handle.unref()
  return () => clearInterval(handle)
}

/** The look task ids, read once per pass: every scan filters on them. */
function lookTaskIdsOf(store: LedgerStore): ReadonlySet<string> {
  return new Set(
    store
      .listTasks()
      .filter((task) => task.source === LOOK_AROUND_SOURCE)
      .map((task) => task.id)
  )
}

/**
 * Whether the classifier has already judged this run. The store's latch names one run; read as a
 * watermark over the (startedAt, id) order the classifier itself uses, it covers every run before
 * it: judging strictly oldest-first means "behind the latch" and "judged" are the same fact, and a
 * second terminal run can never let the first be counted twice by moving the latch past it.
 */
function judgedAlready(
  store: LedgerStore,
  run: StewardRunSummary,
  latchedRunId: string | null
): boolean {
  if (latchedRunId === null) {
    return false
  }
  if (latchedRunId === run.id) {
    return true
  }
  const latchedRun = store.getRun(latchedRunId)
  if (latchedRun === null) {
    return false
  }
  return (
    run.startedAt < latchedRun.startedAt ||
    (run.startedAt === latchedRun.startedAt && run.id.localeCompare(latchedRun.id) <= 0)
  )
}

/**
 * The settlement barrier (§4.6): while the run still owns a `pending` decision younger than the
 * stalled-claim age, its settlement may simply not have landed yet — the acceptance call runs up to
 * 120s after the run ends. Only a claim old enough to be dead (`STALLED_CLAIM_MINUTES`, the same
 * age boot's stalled-claim report uses) releases the classifier.
 *
 * A settlement in flight *before its first row exists* holds the barrier too, and this pass makes
 * that window itself: ③ stops the run and the snapshot below is read after the stop, so when the run's
 * own terminal write beats that read, ④ judges a run whose `run-ended` trigger is still on its way to
 * the router — no decision row yet, so the pending-claim arm above cannot see the settlement coming
 * (12-30 run `b875b4f6`: terminal 00:30:29.346, `evidence-passed` 00:31:00.408. Across the 46 settled
 * looks on that box this gap spans 0.15s to 75.8s, mean 10.4s — a pass reading inside it is reading a
 * run that has no verdict row yet, which is exactly what "not judged" means here).
 * Judging inside that window counts a passed look as a failure and burns the latch, so a missing
 * outcome row means "no verdict yet" until the same age has passed. Exempt endings are filtered by
 * the caller: they never owe a row, and waiting on one would park the queue behind it.
 */
function barrierHolds(store: LedgerStore, run: StewardRunSummary, now: number): boolean {
  const cutoff = now - STALLED_CLAIM_MINUTES * 60_000
  if (
    store
      .listDecisions({ runId: run.id })
      .some((decision) => decision.stage === 'pending' && decision.at > cutoff)
  ) {
    return true
  }
  return store.getOutcome(run.id) === null && (run.endedAt ?? run.startedAt) > cutoff
}

/** Endings that are not the look's failure (design §4.6's 不动 row). */
const EXEMPT_ENDING_REASONS = ['admission-deferred', 'merged', 'host_pressure', 'host-refused']

/** Whether the run's own ending event names a deferral/refusal rather than an attempt. */
function isExemptEnding(store: LedgerStore, runId: string): boolean {
  return store.listEvents(runId).some((event) => {
    if (event.kind !== 'failed') {
      return false
    }
    try {
      const parsed: unknown = JSON.parse(event.payload)
      if (typeof parsed !== 'object' || parsed === null || !('reason' in parsed)) {
        return false
      }
      const reason = parsed.reason
      if (typeof reason !== 'string') {
        return false
      }
      return EXEMPT_ENDING_REASONS.includes(reason) || reason.startsWith('refused')
    } catch {
      return false
    }
  })
}

/** The one cleared ending a look can reach (§4.6): evidence passed (accepted treated as success). */
function clearedEnding(store: LedgerStore, runId: string): boolean {
  const outcome = store.getOutcome(runId)?.outcome
  return outcome === 'evidence-passed' || outcome === 'accepted'
}

/** The external trigger a due day slot mints (§4.1): `externalId` is the origin key itself. */
function lookTriggerOf(projectId: string, originKey: string): RouterTrigger {
  return {
    kind: 'external',
    id: originKey,
    projectId,
    source: LOOK_AROUND_SOURCE,
    summary: LOOK_SUMMARY,
    rawRef: { source: LOOK_AROUND_SOURCE, externalId: originKey },
    plannedAt: null,
    originKey
  }
}
