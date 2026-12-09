import { nextUpdatedAt } from './ledger-cursor'
import { SerializedRunWriter } from './store-run-writes'

/**
 * The look's own state row (M5 §4.6, D-M5-7): one per project, holding the last look, the streak of
 * consecutive failed looks, and the pause that streak earns. It lives in the ledger rather than in
 * settings because the classifier must read and write it in one transaction with its latch.
 */

/** How many consecutive failed looks pause the feature. */
export const LOOK_PAUSE_STREAK = 10

const ROW_COLUMNS =
  'projectId, lastLookAt, failureStreak, pausedAt, pausedReason, lastClassifiedRunId, updatedAt'

/** What one classification answered: counted, cleared, or already counted for this run. */
export type LookClassification = {
  outcome: 'counted' | 'cleared' | 'already'
  streak: number
  paused: boolean
}

/** The look surface the ledger API exposes (v14, M5). */
export type StewardLookStateStore = {
  getLookState(projectId: string): LookState | null
  /**
   * The one writer of `failureStreak` (M5 §4.6). The latch is `lastClassifiedRunId`: the same run
   * classified twice counts once. A failure increments the streak and pauses at `LOOK_PAUSE_STREAK`;
   * a success clears the streak but never the pause — only a person does that.
   */
  recordLookClassification(input: {
    projectId: string
    runId: string
    now: number
    failure: boolean
  }): LookClassification
  /** Record that a look happened (a day slot spent): the newest time wins. */
  noteLookRun(projectId: string, at: number): void
  /** A person re-opened a paused look: the pause and the streak it earned reset together. */
  clearLookPause(projectId: string, now: number): void
}

export abstract class SerializedLookStateWriter extends SerializedRunWriter {
  getLookState(projectId: string): LookState | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${ROW_COLUMNS} FROM steward_look_state WHERE projectId = ?`)
      .get(projectId)
    return row === undefined ? null : toLookState(row)
  }

  recordLookClassification(input: {
    projectId: string
    runId: string
    now: number
    failure: boolean
  }): LookClassification {
    return this.runSerializedWrite(() => {
      const current = this.getLookState(input.projectId)
      // The latch: a run the classifier already judged is not judged again. It is written into the
      // same transaction as the counting, so a crash between the two cannot double-count.
      if (current?.lastClassifiedRunId === input.runId) {
        return {
          outcome: 'already',
          streak: current.failureStreak,
          paused: current.pausedAt !== null
        }
      }
      const streak = input.failure ? (current?.failureStreak ?? 0) + 1 : 0
      const pausedNow = input.failure && streak >= LOOK_PAUSE_STREAK && current?.pausedAt == null
      const pausedAt = pausedNow ? input.now : (current?.pausedAt ?? null)
      const pausedReason = pausedNow ? 'consecutive-failures' : (current?.pausedReason ?? null)
      this.upsertState({
        projectId: input.projectId,
        lastLookAt: current?.lastLookAt ?? null,
        failureStreak: streak,
        pausedAt,
        pausedReason,
        lastClassifiedRunId: input.runId,
        updatedAt: input.now
      })
      return {
        outcome: input.failure ? 'counted' : 'cleared',
        streak,
        paused: pausedAt !== null
      }
    })
  }

  noteLookRun(projectId: string, at: number): void {
    this.runSerializedWrite(() => {
      const current = this.getLookState(projectId)
      const lastLookAt = current?.lastLookAt == null ? at : Math.max(current.lastLookAt, at)
      this.upsertState({
        projectId,
        lastLookAt,
        failureStreak: current?.failureStreak ?? 0,
        pausedAt: current?.pausedAt ?? null,
        pausedReason: current?.pausedReason ?? null,
        lastClassifiedRunId: current?.lastClassifiedRunId ?? null,
        updatedAt: Math.max(at, current?.updatedAt ?? at)
      })
    })
  }

  clearLookPause(projectId: string, now: number): void {
    this.runSerializedWrite(() => {
      const current = this.getLookState(projectId)
      this.upsertState({
        projectId,
        lastLookAt: current?.lastLookAt ?? null,
        // Re-opening starts the streak over: keeping it at the threshold would re-pause on the very
        // next failure and the re-open would be a one-shot.
        failureStreak: 0,
        pausedAt: null,
        pausedReason: null,
        lastClassifiedRunId: current?.lastClassifiedRunId ?? null,
        updatedAt: now
      })
    })
  }

  private upsertState(state: LookState): void {
    this.db
      .prepare(
        `INSERT INTO steward_look_state (${ROW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (projectId) DO UPDATE SET
           lastLookAt = excluded.lastLookAt,
           failureStreak = excluded.failureStreak,
           pausedAt = excluded.pausedAt,
           pausedReason = excluded.pausedReason,
           lastClassifiedRunId = excluded.lastClassifiedRunId,
           updatedAt = excluded.updatedAt`
      )
      .run(
        state.projectId,
        state.lastLookAt,
        state.failureStreak,
        state.pausedAt,
        state.pausedReason,
        state.lastClassifiedRunId,
        Math.max(state.updatedAt, nextUpdatedAt(this.db))
      )
  }
}

/** One project's look state, as the settings view and the pass read it. */
export type LookState = {
  projectId: string
  /** When the last day slot was spent, or null before the first look. */
  lastLookAt: number | null
  /** Consecutive failed looks; a passing look resets it, and so does a person's re-open. */
  failureStreak: number
  pausedAt: number | null
  pausedReason: string | null
  /** The run the latch names: the last one the classifier judged. */
  lastClassifiedRunId: string | null
  updatedAt: number
}

function toLookState(row: Record<string, unknown>): LookState {
  return {
    projectId: String(row.projectId),
    lastLookAt: row.lastLookAt == null ? null : Number(row.lastLookAt),
    failureStreak: Number(row.failureStreak ?? 0),
    pausedAt: row.pausedAt == null ? null : Number(row.pausedAt),
    pausedReason: row.pausedReason == null ? null : String(row.pausedReason),
    lastClassifiedRunId: row.lastClassifiedRunId == null ? null : String(row.lastClassifiedRunId),
    updatedAt: Number(row.updatedAt ?? 0)
  }
}
