/**
 * The schedule channels (M4 §5.4): list the timers a project holds, and create one from a person's
 * own words. These are **desktop-local writes** on purpose — §6.2 fixes the remote write surface at
 * exactly two methods (`steward.humanAction`, `steward.control`), and "orcad 不注册任何其它 steward
 * 写方法", so creating a timer over RPC would be a third one.
 *
 * Creation goes through `createSchedule` (`triggers/schedule-create.ts`) rather than writing the row
 * here: the dialect refusal, the acceptance refusal and the "row and its first 30 days land together"
 * ordering are that function's contract, and a second write path would have to restate all three.
 */
import { ipcMain } from 'electron'
import type {
  StewardCreateScheduleArgs,
  StewardCreateScheduleResult,
  StewardError,
  StewardListSchedulesArgs,
  StewardListSchedulesResult,
  StewardScheduleView
} from '../../shared/steward-view-types'
import { emitStewardChanged } from '../steward/ledger/change-notifier'
import type { StewardSchedule } from '../steward/ledger/store-schedules'
import { createSchedule } from '../steward/triggers/schedule-create'
import {
  INVALID_INPUT,
  isNonBlankString,
  isOptionalNonBlankString,
  PROJECT_NOT_FOUND,
  withLedger
} from './steward-ipc-support'

/** The two refusals `createSchedule` makes, as codes; the main process returns no copy. */
const SCHEDULE_UNREADABLE: StewardError = { error: { code: 'steward_schedule_unreadable' } }
const SCHEDULE_NO_ACCEPTANCE: StewardError = { error: { code: 'steward_schedule_no_acceptance' } }

/** The row as the view reads it: one field list for the IPC answer, pinned by a test. */
export function toScheduleView(schedule: StewardSchedule): StewardScheduleView {
  return {
    id: schedule.id,
    projectId: schedule.projectId,
    rrule: schedule.rrule,
    text: schedule.text,
    parserVersion: schedule.parserVersion,
    enabled: schedule.enabled,
    nextAt: schedule.nextAt,
    materializedUntil: schedule.materializedUntil,
    semanticsPinned: schedule.semanticsPinned,
    createdAt: schedule.createdAt
  }
}

export function registerStewardScheduleHandlers(): void {
  ipcMain.handle(
    'steward:listSchedules',
    (_event, args?: StewardListSchedulesArgs): StewardListSchedulesResult => {
      if (!isListSchedulesArgs(args)) {
        return INVALID_INPUT
      }
      const projectId = args?.projectId
      // The store lists every timer; the project scope filters here, like `listRuns` and `listTasks`.
      return withLedger((ledger) => ({
        schedules: ledger.listSchedules(projectId).map(toScheduleView)
      }))
    }
  )

  ipcMain.handle(
    'steward:createSchedule',
    (_event, args?: StewardCreateScheduleArgs): StewardCreateScheduleResult => {
      // Empty `text`/`acceptance` is deliberately **not** `invalid input`: emptiness is the §5.4
      // refusal with its own code (`no-acceptance`), and it is `createSchedule` that decides it.
      if (!isCreateScheduleArgs(args)) {
        return INVALID_INPUT
      }
      const project = withLedger((ledger) => ledger.getProject(args.projectId))
      if (project === null) {
        return PROJECT_NOT_FOUND
      }
      if ('error' in project) {
        return project
      }
      const created = withLedger((ledger) =>
        createSchedule({
          store: ledger,
          projectId: args.projectId,
          rrule: args.rrule,
          text: args.text,
          acceptance: args.acceptance,
          now: Date.now()
        })
      )
      if ('error' in created) {
        return created
      }
      if (!created.ok) {
        return created.reason === 'unreadable-schedule'
          ? SCHEDULE_UNREADABLE
          : SCHEDULE_NO_ACCEPTANCE
      }
      // After the write: a listener must never be told about a timer that was refused.
      emitStewardChanged('project', args.projectId)
      return { ok: true, schedule: toScheduleView(created.schedule) }
    }
  )
}

/**
 * `undefined` is the whole-ledger list; anything else must be an object whose only field, when
 * present, is a non-blank project id. An optional chain would read `null`, an array or a primitive
 * as `undefined` and answer *every project's* timers — a malformed request widening its own scope.
 */
function isListSchedulesArgs(value: unknown): value is StewardListSchedulesArgs | undefined {
  if (value === undefined) {
    return true
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  return isOptionalNonBlankString((value as StewardListSchedulesArgs).projectId)
}

/**
 * The shape the handler accepts. `text` and `acceptance` may be empty strings — that is the
 * `no-acceptance` refusal, not a malformed request — but they must be strings, and the project and
 * timer text must be non-blank before anything reaches the store.
 */
function isCreateScheduleArgs(value: unknown): value is StewardCreateScheduleArgs {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const args = value as Partial<StewardCreateScheduleArgs>
  return (
    isNonBlankString(args.projectId) &&
    isNonBlankString(args.rrule) &&
    typeof args.text === 'string' &&
    typeof args.acceptance === 'string'
  )
}
