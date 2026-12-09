import { SerializedControlStateWriter } from './store-control-state'
import { nextUpdatedAt } from './ledger-cursor'
import type { TaskCreateInput } from './store-inputs'
import type { StewardTask } from './types'

/**
 * The one task INSERT, shared by `createTask` and `beginAttemptRun` so the two cannot drift on which
 * v8 fields a new task gets. Split out of `store-run-writes.ts` for the file's own line budget; it
 * is a mixin so the writer chain (and its single write funnel) stays one inheritance path.
 */
export abstract class SerializedTaskWriter extends SerializedControlStateWriter {
  protected insertTask(input: TaskCreateInput): StewardTask {
    const task: StewardTask = {
      id: input.id,
      projectId: input.projectId,
      goal: input.goal,
      acceptance: input.acceptance,
      // v1 task state only records "active". Terminal state is derived by aggregating the
      // task's runs, so a freshly created task starts as running and never stores finished.
      state: 'running',
      createdAt: Date.now(),
      attemptCount: input.attemptCount ?? 0,
      acceptanceJson: input.acceptanceJson ?? null,
      parentTaskId: input.parentTaskId ?? null,
      handledAt: input.handledAt ?? null,
      source: input.source ?? ''
    }
    this.db
      .prepare(
        `INSERT INTO steward_tasks
           (id, projectId, goal, acceptance, state, createdAt, attemptCount, acceptanceJson,
            parentTaskId, handledAt, source, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.projectId,
        task.goal,
        task.acceptance,
        task.state,
        task.createdAt,
        task.attemptCount,
        task.acceptanceJson,
        task.parentTaskId,
        task.handledAt,
        task.source,
        nextUpdatedAt(this.db)
      )
    return task
  }
}
