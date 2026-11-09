import { describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import {
  OUTCOME,
  claim,
  freshFileLedger,
  makeStore,
  seedOutcome
} from './store-router-fixtures.test-support'

// The M3 ledger writes: the decision claim and its settlement, overrides, run outcomes, and the
// composite writers that must commit several rows or none. `runSerializedWrite` refuses nested
// writes, so every "two things, one transaction" here is one store method calling private SQL
// helpers — a composite that nests fails with "overlapped another write".

describe('settleAcceptance', () => {
  it('advances an outcome forward but never back, and isTaskAccepted follows it', () => {
    const { store: s, path } = freshFileLedger()
    const { id } = claim(s)
    // The runner records `evidence-passed` before a person looks; this path may not conclude it
    // (S1), so the state it starts from is seeded.
    seedOutcome(path, { runId: 'r1', taskId: 't1', outcome: 'evidence-passed' })
    expect(s.isTaskAccepted('t1')).toBe(false)
    s.settleAcceptance({
      decisionId: id,
      evidenceJson: '{}',
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'accepted',
        evidenceJson: '{}',
        decidedBy: 'human:accept-output',
        at: 2
      }
    })
    expect(s.isTaskAccepted('t1')).toBe(true)
    expect(() =>
      s.settleAcceptance({
        decisionId: id,
        evidenceJson: '{}',
        outcome: {
          runId: 'r1',
          taskId: 't1',
          outcome: 'rejected',
          evidenceJson: '{}',
          decidedBy: 'auto',
          at: 3
        }
      })
    ).toThrow(/terminal/)
  })

  it('never concludes evidence-passed: that verdict is still waiting for a person', () => {
    const s = makeStore()
    const { id } = claim(s)

    expect(() =>
      s.settleAcceptance({ decisionId: id, outcome: OUTCOME('evidence-passed') })
    ).toThrow(/steward_outcome_transition/)

    expect(s.getOutcome('r1')).toBeNull()
    expect(s.getDecision(id)?.stage).toBe('pending')
  })

  it('refuses to downgrade a passed report to rejected: the card is already waiting', () => {
    const { store: s, path } = freshFileLedger()
    const { id } = claim(s)
    seedOutcome(path, { runId: 'r1', taskId: 't1', outcome: 'evidence-passed' })

    expect(() => s.settleAcceptance({ decisionId: id, outcome: OUTCOME('rejected') })).toThrow(
      /terminal/
    )
    expect(s.getOutcome('r1')?.outcome).toBe('evidence-passed')
  })

  it('advances a rejected outcome to failed when the retry budget is spent', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleAcceptance({ decisionId: id, outcome: OUTCOME('rejected') })

    s.settleAcceptance({ decisionId: id, outcome: OUTCOME('failed') })

    expect(s.getOutcome('r1')?.outcome).toBe('failed')
    expect(s.isTaskAccepted('t1')).toBe(false)
  })

  it('refuses a rejected run accepting straight away: the retried attempt has not passed yet', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleAcceptance({ decisionId: id, outcome: OUTCOME('rejected') })

    expect(() => s.settleAcceptance({ decisionId: id, outcome: OUTCOME('accepted') })).toThrow(
      /terminal/
    )
    expect(s.getOutcome('r1')?.outcome).toBe('rejected')
  })

  it('refuses an outcome outside the enum, writing neither the outcome nor the decision', () => {
    const s = makeStore()
    const { id } = claim(s)

    expect(() =>
      s.settleAcceptance({ decisionId: id, evidenceJson: '{}', outcome: OUTCOME('bogus') })
    ).toThrow(/outcome/)

    expect(s.getOutcome('r1')).toBeNull()
    expect(s.getDecision(id)?.stage).toBe('pending')
  })

  it('settles the decision in the same commit, so an acceptance is never half-written', () => {
    const s = makeStore()
    const { id } = claim(s)

    s.settleAcceptance({ decisionId: id, evidenceJson: '{}', outcome: OUTCOME('accepted') })

    expect(s.getDecision(id)).toMatchObject({ stage: 'applied' })
  })

  it('rolls back both writes when the outcome write fails', () => {
    const s = makeStore()
    const { id } = claim(s)
    expect(() =>
      s.settleAcceptance({
        decisionId: id,
        evidenceJson: '{}',
        outcome: {
          runId: 'r1',
          taskId: null as never,
          outcome: 'accepted',
          evidenceJson: '{}',
          decidedBy: 'x',
          at: 1
        }
      })
    ).toThrow()
    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('r1')).toBeNull()
  })

  it('rolls the decision back when the outcome row cannot be written', () => {
    const { store: s, path } = freshFileLedger()
    const { id } = claim(s)
    const db = new SyncDatabase(path)
    try {
      db.exec(
        "CREATE TRIGGER refuse_outcome BEFORE INSERT ON steward_run_outcomes BEGIN SELECT RAISE(ABORT, 'disk full'); END"
      )
    } finally {
      db.close()
    }

    expect(() => s.settleAcceptance({ decisionId: id, outcome: OUTCOME('accepted') })).toThrow(
      /disk full/
    )
    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('r1')).toBeNull()
  })
})
