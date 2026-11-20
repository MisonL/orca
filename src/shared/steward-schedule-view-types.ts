/**
 * The schedule half of the renderer-visible steward contract (M4 §5.4), as it crosses IPC.
 *
 * It lives beside `steward-view-types.ts` rather than inside it only because that file is held to the
 * 300-line budget; every consumer still imports the names from `steward-view-types`.
 */
import type { StewardError } from './steward-view-types'

/**
 * One timer (M4 §5.4), as the person who created it sees it. `text` is the person's own sentence for
 * what the timer produces — local input typed in this view, not recorded external content — so it
 * crosses IPC unconditionally, unlike a task's goal. `acceptance` is deliberately absent: it is a
 * creation-time admission check (C-M4-3) and the v10 table does not keep it.
 */
export type StewardScheduleView = {
  id: string
  projectId: string
  /** The timer text exactly as written: cron, or the restricted RRULE (§5.4). */
  rrule: string
  text: string
  /** Which dialect reading wrote the materialised instants; the view only displays it. */
  parserVersion: number
  enabled: boolean
  nextAt: number | null
  materializedUntil: number | null
  /** The person's answer to a parser-version card: `'pinned'` keeps old readings, NULL waits. */
  semanticsPinned: 'pinned' | 'current' | null
  createdAt: number
}

/**
 * M4 §5.4: the timers a project holds, oldest first. `projectId` absent lists every project's —
 * the same optional-scope convention `listRuns` and `listTasks` use.
 */
export type StewardListSchedulesArgs = {
  projectId?: string
}

/**
 * M4 §5.4 / C-M4-3: create one timer from a person's own words. `acceptance` is required here even
 * though the row does not keep it: the refusal is the design's point — a timer created without a
 * stated bar becomes a card a day asking what "done" means.
 */
export type StewardCreateScheduleArgs = {
  projectId: string
  rrule: string
  text: string
  acceptance: string
}

export type StewardListSchedulesResult = { schedules: StewardScheduleView[] } | StewardError
export type StewardCreateScheduleResult = { ok: true; schedule: StewardScheduleView } | StewardError
