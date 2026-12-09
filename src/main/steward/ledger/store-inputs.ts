/**
 * Input shapes the store narrows for its own writes: a row's read type carries every column, while a
 * write fills in what the ledger defaults and leaves the reserved v8 fields alone unless named.
 */
import type { StewardProjectEvent, StewardTask } from './types'

/** What `createTask` accepts: the columns a caller names, plus the v8 fields only when it has them. */
export type TaskCreateInput = Omit<
  StewardTask,
  | 'createdAt'
  | 'state'
  | 'attemptCount'
  | 'acceptanceJson'
  | 'parentTaskId'
  | 'handledAt'
  | 'source'
> &
  Partial<
    Pick<StewardTask, 'attemptCount' | 'acceptanceJson' | 'parentTaskId' | 'handledAt' | 'source'>
  >

/**
 * What `insertProjectEvent` accepts. `handled` is never set at insert (the marker means a person
 * answered), and the v8 dedupe columns are optional so a project-wide event leaves them `NULL`.
 */
export type ProjectEventInsert = Omit<
  StewardProjectEvent,
  'id' | 'handled' | 'runId' | 'taskId' | 'dedupeKey'
> & {
  runId?: string | null
  taskId?: string | null
  /** At most one row per (projectId, dedupeKey); `NULL` never collides. */
  dedupeKey?: string | null
}
