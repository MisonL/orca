/**
 * The schedule adapter (M4 §5.4): the only thing that turns a timer into work.
 *
 * A pass does three things per enabled schedule, in this order, and each one has a failure mode the
 * design names:
 *
 * 1. **Can this build still read the text the way the row was written?** A schedule stores the
 *    `parserVersion` that produced its materialised instants. A newer build whose reading differs
 *    must not quietly move times a person already relies on — it asks (§5.4 三态) and, until
 *    answered, **stops rolling**; what is already materialised still fires.
 * 2. **Roll the window forward** to 30 days past now, never re-writing an instant already stored.
 *    Rolling is the only thing an unanswered question blocks; firing is not.
 * 3. **Fire what is due**: consume the oldest due occurrence and produce the `external` trigger for
 *    it, recording the event whether or not it is allowed to dispatch (C-M4-1).
 *
 * Nothing here keeps state of its own. A restart re-reads the rows and continues: the materialised
 * instants are the future, and `takeDueOccurrence` is the one write that consumes an instant.
 */
import { randomUUID } from 'node:crypto'
import { emitStewardChanged } from '../ledger/change-notifier'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import type { LedgerStore } from '../ledger/store'
import type { StewardSchedule } from '../ledger/store-schedules'
import { scheduleExternalId, scheduleOriginKey } from './origin-keys'
import { admitEvent } from './admission'
import type { AvailablePrerequisites, ExternalEventState } from './trigger-model'
import { notifyScheduleFired } from './schedule-notice'
import {
  MATERIALIZE_DAYS,
  SCHEDULE_PARSER_VERSION,
  materializeOccurrences,
  readScheduleDialect,
  type ScheduleDialect
} from './schedule-dialect'

const DAY_MS = 24 * 60 * 60 * 1000

/** How many due instants one pass fires before leaving the rest to the next minute. */
export const MAX_FIRINGS_PER_PASS = 3

/**
 * The readers this build carries, by version. A schedule pinned to a version not in here cannot be
 * rolled — moving its times with today's reader is exactly what pinning refuses (§5.4).
 */
type ScheduleReader = (text: string) => ScheduleDialect | null
export type ScheduleReaderMap = ReadonlyMap<number, ScheduleReader>

const READERS: ScheduleReaderMap = new Map<number, ScheduleReader>([
  [
    SCHEDULE_PARSER_VERSION,
    (text: string) => {
      const read = readScheduleDialect(text)
      return read.ok ? read.dialect : null
    }
  ]
])

export type ScheduleScanInput = {
  store: LedgerStore
  /** The capabilities this build has in place, asked once per pass (C-M4-21). */
  capabilities: () => AvailablePrerequisites
  submit: (trigger: RouterTrigger) => void
  now: () => number
  intervalMs?: number
  /**
   * Whether the machine is fully awake (M4 §8.1 ruling, borrowed from the upstream bots' wake
   * settle): a pass inside a dark wake starts nothing. A dark wake lasts seconds and ends by the
   * machine sleeping again, so work started in one is frozen a moment later and its CLI can fail
   * on a network that is not up yet. Absent means "assume settled" — a host with no power clock.
   */
  settled?: () => boolean
  /**
   * The readers this pass carries, by version; defaults to the build's own. §5.4 keeps an old
   * parser as a code copy beside its `parserVersion`, so "按旧时点" can keep rolling with it — this
   * parameter is how a test can carry a second reader and drive that path.
   */
  readers?: ScheduleReaderMap
  /**
   * M4 §5.3 7H: a due instant that actually dispatched may be announced to IM. Best-effort — the
   * trigger is already recorded and submitted, and a failing notice must not stop the next instant.
   */
  notifyFired?: (input: {
    projectId: string
    externalId: string
    text: string
    at: number
  }) => Promise<void> | void
}

/** What one pass did, for the caller's log and for the tests to assert on. */
export type SchedulePassSummary = {
  rolled: string[]
  fired: string[]
  asked: string[]
  blocked: string[]
  /** Schedules whose materialised future ran out and cannot be extended (§5.4「已用完」). */
  exhausted: string[]
}

/**
 * One pass over every enabled schedule. Synchronous: every store call it makes is a synchronous
 * statement, and the only asynchronous part — dispatching — is handed to `submit`, which the router
 * already serializes.
 */
export function runSchedulePass(input: ScheduleScanInput, now: number): SchedulePassSummary {
  const summary: SchedulePassSummary = {
    rolled: [],
    fired: [],
    asked: [],
    blocked: [],
    exhausted: []
  }
  // Nothing is read, rolled or consumed inside a dark wake: the pass simply does not happen, and the
  // first pass after the machine has stayed awake fires the same due instant — no occurrence is lost,
  // because consuming one is what `fireDue` below does and it is not reached.
  if (input.settled?.() === false) {
    return summary
  }
  const readers = input.readers ?? READERS
  for (const schedule of input.store.listSchedules()) {
    if (!schedule.enabled) {
      continue
    }
    const reader = readerFor(schedule, now, input.store, summary, readers)
    if (reader !== null) {
      roll(schedule, reader, now, input.store, summary)
    }
    fireDue(schedule, now, input, summary)
    // After firing, so the instant that emptied the window is not also the one that hides it: §5.4
    // 无人回答 → 已物化的照常触发，最后一条触发后出「该计划已用完」卡并停。Without this the schedule
    // stops in the one way the design rules out — silently.
    if (reader === null) {
      reportExhausted(schedule, now, input.store, summary)
    }
  }
  return summary
}

/**
 * Which reader may roll this schedule, or null when none may.
 *
 * `parserVersion === this build's` is the ordinary case. Anything else means a different reading
 * produced the instants already on disk, and three things can be true:
 *
 *   - the person already answered `pinned`: keep materialising with **that** reader. §5.4 keeps an
 *     old parser as a code copy beside its `parserVersion`; when this build carries that copy it
 *     rolls the frozen way, and when it does not (the copy was dropped in some later upgrade) rolling
 *     stops — never read today's way, which is the exact thing "keep the old times" refused.
 *   - the person already answered `current`: today's reader is the one they chose.
 *   - nobody answered: compare. If today's reading puts every not-yet-fired instant where the stored
 *     ones already are, there is nothing to ask about and the row adopts the new version; the moment
 *     one differs, the row asks (§5.4: 出卡问「按新语义/按旧时点」) and **stops rolling** until answered.
 */
function readerFor(
  schedule: StewardSchedule,
  now: number,
  store: LedgerStore,
  summary: SchedulePassSummary,
  readers: ScheduleReaderMap
): ScheduleReader | null {
  const mine = readers.get(SCHEDULE_PARSER_VERSION) ?? null
  if (schedule.parserVersion === SCHEDULE_PARSER_VERSION) {
    return mine
  }
  if (schedule.semanticsPinned === 'pinned') {
    return readers.get(schedule.parserVersion) ?? null
  }
  if (schedule.semanticsPinned === 'current') {
    return mine
  }
  if (mine === null) {
    return null
  }
  const stored = store.listOccurrences(schedule.id)
  // Nothing was ever materialised: there is no time on disk for the new reading to disagree with, so
  // there is nothing to ask. A row that *had* a window all of whose instants have fired is the
  // opposite case — the future ran out unanswered, and adopting here would be the silent "按新语义
  // 偷跑" §5.4 rules out. That row stays stopped; `reportExhausted` raises the card.
  if (stored.length === 0) {
    store.adoptScheduleParserVersion(schedule.id, SCHEDULE_PARSER_VERSION)
    return mine
  }
  if (stored.every((occurrence) => occurrence.state === 'fired')) {
    return null
  }
  const dialect = mine(schedule.rrule)
  if (dialect !== null && agreesWithStored(schedule.id, stored, dialect)) {
    store.adoptScheduleParserVersion(schedule.id, SCHEDULE_PARSER_VERSION)
    return mine
  }
  summary.asked.push(schedule.id)
  askAboutSemantics(schedule, now, store)
  return null
}

/**
 * Whether today's reading would produce the instants already written and still ahead: every unfired
 * occurrence of this schedule appears in the newly computed set. Fired ones are history — recomputing
 * them is allowed to disagree, and §5.4 says the past is not revisited.
 */
function agreesWithStored(
  scheduleId: string,
  stored: ReturnType<LedgerStore['listOccurrences']>,
  dialect: ScheduleDialect
): boolean {
  // Every caller has already ruled out a window with nothing unfired in it (empty → adopt;
  // all-fired → stay stopped), so `unfired` is non-empty here and `Math.min()` has something to read.
  const unfired = stored.filter((occurrence) => occurrence.state !== 'fired')
  const from = Math.min(...unfired.map((occurrence) => occurrence.at)) - 60_000
  const computed = new Set(
    materializeOccurrences(scheduleId, dialect, from).map((occurrence) => occurrence.at)
  )
  return unfired.every((occurrence) => computed.has(occurrence.at))
}

/** One card per schedule: the same question, however many passes notice it. */
function askAboutSemantics(schedule: StewardSchedule, now: number, store: LedgerStore): void {
  const wrote = store.appendProjectEventOnce({
    projectId: schedule.projectId,
    kind: 'decision-pending',
    dedupeKey: `schedule-semantics:${schedule.id}`,
    payload: JSON.stringify({
      detail: `定时任务「${schedule.rrule}」（${schedule.text}）的解析方言变了：新版本会算出不一样的时点。按新语义（未来时点会被重算）还是按旧时点（保持已物化的时间，继续用旧解析器滚动）？未回答前不会再物化新的时点，已物化的照常触发。`
    }),
    at: now
  })
  if (wrote) {
    emitStewardChanged('decision', schedule.projectId)
  }
}

/** Extend the materialised window to 30 days past `now`, and record where the frontier now is. */
function roll(
  schedule: StewardSchedule,
  reader: (text: string) => ScheduleDialect | null,
  now: number,
  store: LedgerStore,
  summary: SchedulePassSummary
): void {
  const dialect = reader(schedule.rrule)
  if (dialect === null) {
    // The stored text no longer reads. Not fatal: whatever is materialised still fires, and the
    // schedule simply stops gaining new instants — a person sees it in the list, not a silent stop.
    return
  }
  const horizon = now + MATERIALIZE_DAYS * DAY_MS
  // `null` is never rolled; a stored 0 would be a boundary at the epoch, which no schedule means.
  const from = schedule.materializedUntil ?? now
  if (from >= horizon) {
    return
  }
  const occurrences = materializeOccurrences(schedule.id, dialect, from).filter(
    (occurrence) => occurrence.at <= horizon
  )
  if (occurrences.length > 0) {
    store.rollOccurrences(schedule.projectId, occurrences)
    summary.rolled.push(schedule.id)
  }
  const last = occurrences.at(-1)?.at ?? from
  store.advanceScheduleWindow(schedule.id, {
    nextAt: nextUnfiredOf(store, schedule.id) ?? last,
    materializedUntil: last
  })
}

/** The earliest instant of this schedule that has not fired, or null when none is left. */
function nextUnfiredOf(store: LedgerStore, scheduleId: string): number | null {
  const unfired = store.listOccurrences(scheduleId).filter((each) => each.state !== 'fired')
  return unfired.length === 0 ? null : (unfired[0]?.at ?? null)
}

/**
 * Consume what is due and hand each instant to the router as an `external` trigger.
 *
 * The trigger row is written **before** the dispatch and whatever the gate answered, because
 * "what arrived and why nothing ran" is the ledger's job (C-M4-1). A refused instant is consumed
 * all the same: it is a time that has passed, and re-recording it every minute would turn a gate
 * into a log flood while doing the same nothing.
 */
function fireDue(
  schedule: StewardSchedule,
  now: number,
  input: ScheduleScanInput,
  summary: SchedulePassSummary
): void {
  const capabilities = input.capabilities()
  for (let fired = 0; fired < MAX_FIRINGS_PER_PASS; fired += 1) {
    const due = input.store.takeDueOccurrence(schedule.id, now)
    if (due === null) {
      return
    }
    summary.fired.push(`${schedule.id}:${String(due.at)}`)
    const externalId = scheduleExternalId(schedule.id, due.at)
    const admitted = admitEvent({
      // The person created this schedule in this project: the two facts a schedule cannot fail.
      projectKnown: true,
      senderAllowed: true,
      chatEventsThisMinute: 0,
      messageBytes: null, // Q-M5-7: a source with no user text has no length to bound
      available: capabilities,
      // Merging is the router's own decision (its snapshot reads the origin claims); answering it
      // here would need a task id this file does not look up.
      inFlightTaskId: null
    })
    const recorded = input.store.recordTrigger({
      id: randomUUID(),
      projectId: schedule.projectId,
      source: 'schedule',
      externalId,
      originKey: scheduleOriginKey(schedule.id),
      summary: schedule.text,
      state: admitted.state,
      at: now
    })
    if (admitted.state.kind !== 'accepted') {
      summary.blocked.push(schedule.id)
      reportBlocked(schedule, admitted.state, now, input.store)
      continue
    }
    if (!recorded.recorded) {
      // A redelivery of the same instant (two processes, a replayed pass) must not dispatch twice.
      continue
    }
    input.submit({
      kind: 'external',
      id: externalId,
      projectId: schedule.projectId,
      source: 'schedule',
      summary: schedule.text,
      rawRef: { source: 'schedule', externalId },
      plannedAt: due.at,
      originKey: scheduleOriginKey(schedule.id)
    })
    notifyScheduleFired(input.notifyFired, {
      projectId: schedule.projectId,
      externalId,
      text: schedule.text,
      at: due.at
    })
  }
}

/**
 * Whether the schedule's materialised future is gone: no reader may roll it, and nothing unfired is
 * left. Only then does §5.4's stopping rule ("该计划已用完，等你选择") apply — a schedule with three
 * weeks of instants still ahead is not "used up" merely because rolling is paused.
 */
function reportExhausted(
  schedule: StewardSchedule,
  now: number,
  store: LedgerStore,
  summary: SchedulePassSummary
): void {
  const all = store.listOccurrences(schedule.id)
  if (all.length === 0 || all.some((each) => each.state !== 'fired')) {
    return
  }
  summary.exhausted.push(schedule.id)
  const wrote = store.appendProjectEventOnce({
    projectId: schedule.projectId,
    kind: 'decision-pending',
    dedupeKey: `schedule-exhausted:${schedule.id}`,
    payload: JSON.stringify({
      detail:
        schedule.semanticsPinned === 'pinned'
          ? `定时任务「${schedule.rrule}」（${schedule.text}）已按下旧时点冻结，但这一版管家没有它冻结的解析器副本，无法继续算出新的时点，已物化的时点也全部触发完了。请重新创建这个定时任务，或改选按新语义。`
          : `定时任务「${schedule.rrule}」（${schedule.text}）已物化的时点全部触发完，而解析方言的变化还没有得到回答，所以没有再往下物化。这个计划已用完，等你选择：按新语义（重算未来时点）还是按旧时点（保持既有时间）。`
    }),
    at: now
  })
  if (wrote) {
    emitStewardChanged('decision', schedule.projectId)
  }
}

/**
 * Say why an instant did not dispatch — once per schedule, not once per instant. A gate that refuses
 * every occurrence would otherwise write a card a minute; the person needs to learn it once.
 */
function reportBlocked(
  schedule: StewardSchedule,
  state: ExternalEventState,
  now: number,
  store: LedgerStore
): void {
  const reason = state.kind === 'skipped' ? state.reason : state.kind
  const wrote = store.appendProjectEventOnce({
    projectId: schedule.projectId,
    kind: 'decision-pending',
    dedupeKey: `schedule-blocked:${schedule.id}`,
    payload: JSON.stringify({
      detail:
        reason === 'prerequisite-missing'
          ? `定时任务「${schedule.rrule}」到点了，但这一版管家还没有把全部安全前提接上，所以没有派发（原因：${reason}）。`
          : `定时任务「${schedule.rrule}」到点了，但没有派发（原因：${reason}）。`
    }),
    at: now
  })
  if (wrote) {
    emitStewardChanged('decision', schedule.projectId)
  }
}

/** Start the pass on an interval; the returned function stops it. */
export function startScheduleScan(input: ScheduleScanInput): () => void {
  const handle = setInterval(() => {
    try {
      runSchedulePass(input, input.now())
    } catch (error) {
      // A closed ledger throws; letting it escape the interval would reach the main-process guard.
      console.error('[steward] a schedule pass failed; the next minute retries:', error)
    }
  }, input.intervalMs ?? 60_000)
  handle.unref()
  return () => clearInterval(handle)
}
