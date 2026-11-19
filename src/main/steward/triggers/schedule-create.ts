/**
 * Creates a schedule from a person's text (M4 §5.4, C-M4-3, C-M4-4).
 *
 * Two refusals at creation, both the design's:
 *
 * - a text this dialect cannot read (`COUNT`, `INTERVAL`, an unparseable cron) is refused **here**,
 *   with the key named — accepting it would produce a timer that never fires or fires far more often
 *   than written, and says nothing;
 * - a text that carries no observable acceptance is refused too (C-M4-3): a timer that asks a person
 *   to fill in what "done" means every morning is a second inbox, not automation.
 *
 * The row is written with `parserVersion` = this build's reader and the first 30 days materialised
 * immediately, so "created" and "has a future" are the same instant rather than two states a crash
 * can separate.
 */
import { randomUUID } from 'node:crypto'
import type { LedgerStore } from '../ledger/store'
import type { StewardSchedule } from '../ledger/store-schedules'
import {
  MATERIALIZE_DAYS,
  SCHEDULE_PARSER_VERSION,
  materializeOccurrences,
  readScheduleDialect
} from './schedule-dialect'

const DAY_MS = 24 * 60 * 60 * 1000

export type CreateScheduleInput = {
  store: LedgerStore
  projectId: string
  /** The timer text: cron, or the restricted RRULE (§5.4). */
  rrule: string
  /** What the timer produces, and how it will be judged. Both are required at creation. */
  text: string
  acceptance: string
  now: number
}

export type CreateScheduleResult =
  | { ok: true; schedule: StewardSchedule }
  | {
      ok: false
      reason: 'unreadable-schedule' | 'no-acceptance'
      detail: string
    }

/** The observation the create call makes; exported so its wording is pinned by a test. */
export function createSchedule(input: CreateScheduleInput): CreateScheduleResult {
  const dialect = readScheduleDialect(input.rrule)
  if (!dialect.ok) {
    return { ok: false, reason: 'unreadable-schedule', detail: dialect.detail }
  }
  // C-M4-3 says "a schedule that cannot be drafted with acceptance criteria is refused at creation".
  // The draft is a model call the create path does not have, so the criterion is the one a person can
  // always give: what result this timer must produce. Empty is the case that produces a card a day.
  if (input.text.trim() === '' || input.acceptance.trim() === '') {
    return {
      ok: false,
      reason: 'no-acceptance',
      detail: 'a schedule needs the task it produces and an observable acceptance for it'
    }
  }
  const horizon = input.now + MATERIALIZE_DAYS * DAY_MS
  const scheduleId = randomUUID()
  const occurrences = materializeOccurrences(scheduleId, dialect.dialect, input.now).filter(
    (occurrence) => occurrence.at <= horizon
  )
  // The instants go in first, the row last. A crash between the two then leaves instants nothing
  // points at (invisible, harmless) rather than an enabled schedule with no future — which a person
  // would see in the list doing nothing, with no way to tell it apart from a working one.
  if (occurrences.length > 0) {
    input.store.rollOccurrences(
      input.projectId,
      occurrences.map((occurrence) => ({ scheduleId, at: occurrence.at }))
    )
  }
  const schedule = input.store.insertSchedule({
    id: scheduleId,
    projectId: input.projectId,
    rrule: input.rrule,
    text: input.text,
    parserVersion: SCHEDULE_PARSER_VERSION,
    nextAt: occurrences[0]?.at ?? null,
    materializedUntil: occurrences.at(-1)?.at ?? null,
    createdAt: input.now
  })
  return { ok: true, schedule }
}
