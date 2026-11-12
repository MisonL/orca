import { IN_FLIGHT_RUN_STATES_SQL } from './run-states'
import { RUN_COLUMNS_JOINED, RUN_SELECT_COLUMNS, toStewardRun } from './rows'
import { SerializedRouterOutcomeWriter } from './store-router-outcomes'
import type { StewardRun } from './types'

/**
 * The two run lookups the router needs by something other than a run id: the session a terminal is
 * attached to, and the run a decision produced. Reads only — no write ever goes through here — kept
 * in their own step of the chain so the dispatch writer stays about writing.
 */
export abstract class SerializedRouterRunReader extends SerializedRouterOutcomeWriter {
  /**
   * The live run a session holds, or null. Only in-flight runs match: attribution is about what is
   * running now, and a terminal run's pty names a process that is gone. An empty pty id names no
   * session (it is what an unattached run carries), so it never matches either.
   */
  findRunByPtyId(ptyId: string): StewardRun | null {
    this.assertOpen()
    if (ptyId === '') {
      return null
    }
    const row = this.db
      .prepare(
        `SELECT ${RUN_SELECT_COLUMNS} FROM steward_runs
          WHERE pty_id = ? AND state IN ${IN_FLIGHT_RUN_STATES_SQL}
          ORDER BY startedAt ASC, id ASC LIMIT 1`
      )
      .get(ptyId)
    return row ? toStewardRun(row) : null
  }

  /** The run a decision produced: the one whose `started` event names it, or null. */
  findRunByDecisionId(decisionId: number): StewardRun | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT ${RUN_COLUMNS_JOINED}
           FROM steward_runs r
          WHERE EXISTS (
                  SELECT 1 FROM steward_events e
                   WHERE e.runId = r.id AND e.kind = 'started'
                     AND json_extract(e.payload, '$.decisionId') = ?
                )
          ORDER BY r.startedAt ASC, r.id ASC
          LIMIT 1`
      )
      .get(decisionId)
    return row ? toStewardRun(row) : null
  }
}
