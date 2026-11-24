/**
 * The remote pane's pure rules: a value off the socket is either the shape this build wrote or it is
 * dropped; a full read is merged into what is on screen without making rows vanish; only an open
 * decision accepts an answer.
 */
import { describe, expect, it } from 'vitest'
import {
  isRemoteDecision,
  isRemoteOutcome,
  mergeRemoteRows,
  narrowRemoteRows,
  narrowRemoteSummary,
  remoteDecisionActions
} from './steward-remote-model'

const summary = {
  ledgerMaxUpdatedAt: 7,
  projects: 2,
  openRuns: 1,
  pendingDecisions: 3,
  pendingCards: 4,
  unpricedEndedRuns: 2,
  budgetBasis: 'run-count',
  globalPausedUntil: null
}

describe('narrowRemoteSummary', () => {
  it('keeps a well-formed summary, including the §9 basis', () => {
    expect(narrowRemoteSummary(summary)).toEqual(summary)
  })

  it('drops a summary missing a count instead of filling in zero', () => {
    const { pendingCards: _dropped, ...rest } = summary
    // Mutation: default missing counts to 0 → the pane claims "no cards" for a broken answer.
    expect(narrowRemoteSummary(rest)).toBeNull()
  })

  it('treats an unknown basis as none, so the pane claims no basis rather than echoing garbage', () => {
    // Mutation: pass `budgetBasis` through unchecked → the pane would render an unknown value.
    expect(narrowRemoteSummary({ ...summary, budgetBasis: 'dollars-ish' })?.budgetBasis).toBeNull()
  })

  it('reads a missing unpriced tally as "not reported", never as zero', () => {
    const { unpricedEndedRuns: _dropped, ...olderHost } = summary
    // Mutation: default the missing tally to 0 → the pane claims a host counted and found none.
    expect(narrowRemoteSummary(olderHost)?.unpricedEndedRuns).toBeNull()
    expect(narrowRemoteSummary({ ...summary, unpricedEndedRuns: -1 })?.unpricedEndedRuns).toBeNull()
    expect(narrowRemoteSummary({ ...summary, unpricedEndedRuns: 3 })?.unpricedEndedRuns).toBe(3)
  })

  it('reads the §8.2 global pause as a raw figure, and anything else as no pause', () => {
    // Mutation: coerce the pause to a boolean here → the pane can no longer say until when, and a
    // clock comparison moves from the view (which knows its own time) into this pure rule.
    expect(narrowRemoteSummary({ ...summary, globalPausedUntil: 9_000 })?.globalPausedUntil).toBe(
      9_000
    )
    const { globalPausedUntil: _omitted, ...olderHost } = summary
    expect(narrowRemoteSummary(olderHost)?.globalPausedUntil).toBeNull()
    expect(
      narrowRemoteSummary({ ...summary, globalPausedUntil: 'tomorrow' })?.globalPausedUntil
    ).toBeNull()
  })
})

describe('narrowRemoteRows', () => {
  it('keeps only rows of the expected shape', () => {
    const rows = narrowRemoteRows(
      {
        rows: [
          {
            decisionRef: 'ref-a',
            projectRef: 'ref-b',
            targetId: 'event:1',
            stage: 'pending',
            at: 1
          },
          { nope: 1 }
        ]
      },
      isRemoteDecision
    )
    expect(rows).toHaveLength(1)
  })

  it('returns null when the answer has no rows array at all', () => {
    // Mutation: return `[]` for a non-read answer → a refusal looks like an empty steward.
    expect(narrowRemoteRows({ error: 'forbidden' }, isRemoteOutcome)).toBeNull()
  })
})

describe('mergeRemoteRows', () => {
  it('replaces a row it already had and keeps ones the read did not return', () => {
    const previous = [
      { ref: 'a', label: 'old' },
      { ref: 'b', label: 'kept' }
    ]
    const incoming = [{ ref: 'a', label: 'new' }]
    // Mutation: assign instead of merge → 'b' disappears on a truncated read.
    expect(mergeRemoteRows(previous, incoming, (row) => row.ref)).toEqual([
      { ref: 'a', label: 'new' },
      { ref: 'b', label: 'kept' }
    ])
  })
})

describe('remoteDecisionActions', () => {
  it('offers both answers while the card is open and none once it is applied', () => {
    expect(remoteDecisionActions('pending')).toEqual(['approve-dispatch-once', 'reject-dispatch'])
    // Mutation: offer answers on applied decisions → the button can only be refused.
    expect(remoteDecisionActions('applied')).toEqual([])
  })
})
