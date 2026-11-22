/**
 * The briefing's unpriced tally (M4 §9): it must ask pricing exactly the settlement's question —
 * through the shared fold — and must judge by the money that moved, not by when rows landed.
 */
import { describe, expect, it } from 'vitest'
import { unpricedEndedOf, type UnpricedLedger } from './unpriced-ended'

function run(id: string, ended = true): { id: string; endedAt: number | null } {
  return { id, endedAt: ended ? 2000 : null }
}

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
  it('names a priced row whose settled money differs from the figure', () => {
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
    // 9 is a finite figure, so the briefing would hide a run that settled at its estimate.
    const count = unpricedEndedOf(ledger({ odd: { estimatedUsd: 9, source: 'legacy' } }), [
      run('odd')
    ])
    expect(count).toBe(1)
  })

  it('treats a priced row without settlement yet as on its way, not unpriced', () => {
    const count = unpricedEndedOf(ledger({ live: { estimatedUsd: 1, source: 'session' } }), [
      run('live')
    ])
    expect(count).toBe(0)
  })

  it('ignores open runs and prices text figures as unquotable', () => {
    // A REAL column can hold 'abc' (SQL even compares it as >= 0); Number() → NaN → unpriced.
    const count = unpricedEndedOf(
      ledger({
        open: { estimatedUsd: 1, source: 'session' },
        text: { estimatedUsd: 'abc', source: 'session' }
      }),
      [run('open', false), run('text')]
    )
    expect(count).toBe(1)
  })
})
