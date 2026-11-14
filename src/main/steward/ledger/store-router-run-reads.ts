import { IN_FLIGHT_RUN_STATES_SQL } from './run-states'
import { RUN_COLUMNS_JOINED, RUN_SELECT_COLUMNS, toStewardRun } from './rows'
import { SerializedRouterOutcomeWriter } from './store-router-outcomes'
import type { StewardRun } from './types'

/**
 * The run lookups the router needs by something other than a run id: the session a terminal is
 * attached to, the run a decision produced, and whether a run was a dispatch (for the boot sweep).
 * Reads only — no write ever goes through here — kept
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
                     -- Lazy on purpose: a started event with a broken payload must read as "not
                     -- this decision", never as a malformed-JSON error on every claim lookup.
                     AND CASE
                           WHEN json_valid(e.payload)
                           THEN json_extract(e.payload, '$.decisionId')
                         END = ?
                )
          ORDER BY r.startedAt ASC, r.id ASC
          LIMIT 1`
      )
      .get(decisionId)
    return row ? toStewardRun(row) : null
  }

  /** The same pair read from the run: a `started` event naming a decision that records a dispatch. */
  findRouterDispatchRun(runId: string): StewardRun | null {
    this.assertOpen()
    const row = this.db
      .prepare(
        `SELECT ${RUN_COLUMNS_JOINED}
           FROM steward_runs r
           JOIN steward_tasks t ON t.id = r.taskId
          WHERE r.id = ?
            AND EXISTS (
                  SELECT 1
                    FROM steward_events e
                    JOIN steward_decisions d
                      ON d.id = CASE
                                  WHEN json_valid(e.payload)
                                  THEN json_extract(e.payload, '$.decisionId')
                                END
                     AND d.projectId = t.projectId
                   WHERE e.runId = r.id
                     AND e.kind = 'started'
                     -- Lazy on purpose: json_valid in an ON clause does not order evaluation, so a
                     -- matched decision with an empty or broken producedJson would throw here.
                     AND CASE
                           WHEN json_valid(d.producedJson)
                           THEN json_extract(d.producedJson, '$.dispatch')
                         END IS NOT NULL
                )
          LIMIT 1`
      )
      .get(runId)
    return row ? toStewardRun(row) : null
  }
}
