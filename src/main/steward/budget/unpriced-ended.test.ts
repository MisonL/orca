/**
 * The briefing's unpriced tally (M4 §9): it asks pricing exactly the settlement's question —
 * through the shared fold — judges by the money that moved, and only ever speaks about runs whose
 * budget actually had an estimate to settle at.
 */
import { describe, expect, it } from 'vitest'
import { unpricedEndedOf, type UnpricedLedger } from './unpriced-ended'

function run(id: string, ended = true): { id: string; endedAt: number | null } {
  return { id, endedAt: ended ? 2000 : null }
}

const claimed = { estimatedUsd: 2, settledAt: 3000 }

function ledger(
  costs: Record<string, { estimatedUsd: unknown; source: unknown } | null>,
  reservations: Record<string, { estimatedUsd: number; settledAt: number | null } | null> = {}
): UnpricedLedger {
  return {
    getRunCost: (runId: string) => costs[runId] ?? null,
    reservationOf: (runId: string) => reservations[runId] ?? null
  }
}

describe('unpricedEndedOf', () => {
  it('names a settled run whose money moved at the estimate, not the row', () => {
    // The row says $1; the reservation settled at its estimate $2 — the row arrived too late to
    // move that money, in the very same millisecond the clocks cannot order.
    const count = unpricedEndedOf(
      ledger(
        { late: { estimatedUsd: 1, source: 'session' } },
        { late: { estimatedUsd: 2, settledAt: 3000 } }
      ),
      [run('late')]
    )
    expect(count).toBe(1)
  })

  it('trusts a settled reservation whose figure matches the priced row', () => {
    const count = unpricedEndedOf(
      ledger(
        { settled: { estimatedUsd: 1, source: 'session' } },
        { settled: { estimatedUsd: 1, settledAt: 3000 } }
      ),
      [run('settled')]
    )
    expect(count).toBe(0)
  })

  it('folds an unknown source exactly like settlement: unpriced', () => {
    // Mutation: skip costReadingOfRow and read the columns raw — 'legacy' is not 'run-count' and
    // 9 is a finite figure, so the briefing would hide a run that settled at its estimate. The row
    // figure must equal the settled money, or the amount check names the run for the wrong reason.
    const count = unpricedEndedOf(
      ledger(
        { odd: { estimatedUsd: 9, source: 'legacy' } },
        { odd: { estimatedUsd: 9, settledAt: 3000 } }
      ),
      [run('odd')]
    )
    expect(count).toBe(1)
  })

  it('never names a run whose budget claimed nothing', () => {
    // No reservation row: the run dispatched while no budget was configured. The sentence the
    // briefing prints ("their budgets settle at the estimate") would be false for it — there is
    // no budget, and nothing ever settled at anything. The priced sibling is the control: the
    // two runs answer differently only through the reservation, never through the cost row.
    // Mutation: drop the reservation check → a host with budget disabled names every ended run.
    expect(unpricedEndedOf(ledger({ free: null }), [run('free')])).toBe(0)
    const count = unpricedEndedOf(
      ledger(
        { free: null, priced: { estimatedUsd: 1, source: 'session' } },
        { priced: { estimatedUsd: 1, settledAt: 3000 } }
      ),
      [run('free'), run('priced')]
    )
    expect(count).toBe(0)
  })

  it('counts an open reservation without a priced row: settlement will use the estimate', () => {
    const count = unpricedEndedOf(
      ledger({ live: null }, { live: { estimatedUsd: 2, settledAt: null } }),
      [run('live')]
    )
    expect(count).toBe(1)
  })

  it('treats a priced row behind an open reservation as on its way, not unpriced', () => {
    const count = unpricedEndedOf(
      ledger(
        { live: { estimatedUsd: 1, source: 'session' } },
        { live: { estimatedUsd: 2, settledAt: null } }
      ),
      [run('live')]
    )
    expect(count).toBe(0)
  })

  it('ignores open runs and prices text figures as unquotable', () => {
    // A REAL column can hold 'abc' (SQL even compares it as >= 0); Number() → NaN → unpriced.
    const count = unpricedEndedOf(
      ledger(
        {
          open: { estimatedUsd: 1, source: 'session' },
          text: { estimatedUsd: 'abc', source: 'session' }
        },
        { open: claimed, text: claimed }
      ),
      [run('open', false), run('text')]
    )
    expect(count).toBe(1)
  })
})
