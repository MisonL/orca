import { SerializedBudgetWriter } from './store-budget'

/**
 * What one run actually cost (M4 §9): three readings of the same fact, recorded with the reading
 * that produced them so a number is never quoted without its provenance.
 *
 * - `session`: the provider's own by-session usage, attributed to this run's session. The closest
 *   thing to the real bill, and the only one that needs the transcript scanner.
 * - `tokens`: tokens counted from telemetry × model price. What is left when the scanner cannot
 *   answer.
 * - `run-count`: no cost data at all — the run counts as one, and the budget falls back to a hard
 *   run count (M3's project 20 / global 200). Quoting a dollar figure here would be an invention.
 *
 * `runId` is the primary key: one run has one cost, and re-recording the same reading is a no-op
 * rather than a second charge.
 */

export type RunCostSource = 'session' | 'tokens' | 'run-count'

export type RunCost = {
  runId: string
  provider: string
  inputTokens: number
  outputTokens: number
  /** Null for `run-count`: there is no dollar figure to quote. */
  estimatedUsd: number | null
  source: RunCostSource
  at: number
}

export type RunCostInput = Omit<RunCost, 'at'> & { at: number }

/** What the day's budget reads: dollars when any run had them, and the count regardless. */
export type DaySpend = {
  runs: number
  /** Sum of `estimatedUsd` over the runs that had one; 0 when none did. */
  usd: number
  /** How many runs contributed no dollar figure, so a caller can say the total is a floor. */
  uncosted: number
}

/** The cost surface the ledger API exposes (v9, §9). */
export type StewardRunCostStore = {
  recordRunCost(input: RunCostInput): boolean
  getRunCost(runId: string): RunCost | null
  daySpend(runIds: readonly string[]): DaySpend
}

const COST_COLUMNS = 'runId, provider, inputTokens, outputTokens, estimatedUsd, source, at'

export abstract class SerializedRunCostWriter extends SerializedBudgetWriter {
  /**
   * Record one run's cost. A second record for the same run keeps the first: the run happened once,
   * and two readings of it are one charge.
   */
  recordRunCost(input: RunCostInput): boolean {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `INSERT INTO steward_run_costs
             (runId, provider, inputTokens, outputTokens, estimatedUsd, source, at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (runId) DO NOTHING`
        )
        .run(
          input.runId,
          input.provider,
          input.inputTokens,
          input.outputTokens,
          input.estimatedUsd,
          input.source,
          input.at
        )
      return Number(changes) === 1
    })
  }

  /** One run's cost, or null when nothing was recorded for it. */
  getRunCost(runId: string): RunCost | null {
    this.assertOpen()
    const row = this.db
      .prepare(`SELECT ${COST_COLUMNS} FROM steward_run_costs WHERE runId = ?`)
      .get(runId)
    return row === undefined ? null : toRunCost(row)
  }

  /**
   * What one day of one scope spent, from the runs that belong to it: the project's runs, or every
   * run. A run with no cost row is counted as one run and nothing in dollars, so `usd` is a floor
   * and `uncosted` says by how many.
   */
  daySpend(runIds: readonly string[]): DaySpend {
    this.assertOpen()
    let usd = 0
    let uncosted = 0
    const cost = this.db.prepare('SELECT estimatedUsd FROM steward_run_costs WHERE runId = ?')
    for (const runId of runIds) {
      const row = cost.get(runId)
      const amount = row?.estimatedUsd
      if (amount === null || amount === undefined) {
        uncosted += 1
        continue
      }
      usd += Number(amount)
    }
    return { runs: runIds.length, usd, uncosted }
  }
}

function toRunCost(row: Record<string, unknown>): RunCost {
  return {
    runId: String(row.runId),
    provider: String(row.provider),
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    estimatedUsd: row.estimatedUsd === null ? null : Number(row.estimatedUsd),
    source: String(row.source) as RunCostSource,
    at: Number(row.at)
  }
}
