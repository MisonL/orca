import { describe, expect, it } from 'vitest'
import SyncDatabase from '../../sqlite/sync-database'
import { OUTCOME, claim, freshFileLedger, makeStore } from './store-router-fixtures.test-support'

// The M3 ledger writes: the decision claim and its settlement, overrides, run outcomes, and the
// composite writers that must commit several rows or none. `runSerializedWrite` refuses nested
// writes, so every "two things, one transaction" here is one store method calling private SQL
// helpers — a composite that nests fails with "overlapped another write".

describe('settleAcceptance', () => {
  // The brief's test, in its original shape: the automatic path concludes `evidence-passed` on a
  // fresh run (design §2.3), and a person's acceptance moves it on to `accepted`.
  it('advances an outcome forward but never back, and isTaskAccepted follows it', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleAcceptance({
      decisionId: id,
      evidenceJson: '{}',
      outcome: {
        runId: 'r1',
        taskId: 't1',
        outcome: 'evidence-passed',
        evidenceJson: '{}',
        decidedBy: 'auto',
        at: 1
      }
    })
    expect(s.getOutcome('r1')?.outcome).toBe('evidence-passed')
    expect(s.getDecision(id)).toMatchObject({ stage: 'applied', verdict: { kind: 'accept' } })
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

  it('refuses a transition the state table does not list, through the one predicate', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleAcceptance({ decisionId: id, outcome: OUTCOME('accepted') })

    // `accepted` is terminal: the refusal is the shared `OUTCOME_SUCCESSORS` check, not a second list.
    expect(() =>
      s.settleAcceptance({ decisionId: id, outcome: OUTCOME('evidence-passed') })
    ).toThrow(/steward_outcome_transition: .*accepted cannot become evidence-passed/)
    expect(s.getOutcome('r1')?.outcome).toBe('accepted')
  })

  it('refuses to reject evidence the automatic path just passed', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleAcceptance({ decisionId: id, outcome: OUTCOME('evidence-passed') })

    // `evidence-passed → rejected` is the human redo path's move; the automatic path may not take it.
    expect(() => s.settleAcceptance({ decisionId: id, outcome: OUTCOME('rejected') })).toThrow(
      /steward_outcome_transition: the automatic path cannot reject evidence it passed/
    )
    expect(s.getOutcome('r1')?.outcome).toBe('evidence-passed')
  })

  it('refuses to mark passed evidence failed or not-verified: no automatic downgrade', () => {
    const s = makeStore()
    const { id } = claim(s)
    s.settleAcceptance({ decisionId: id, outcome: OUTCOME('evidence-passed') })

    expect(() => s.settleAcceptance({ decisionId: id, outcome: OUTCOME('failed') })).toThrow(
      /steward_outcome_transition: outcome for run r1 is terminal: evidence-passed cannot become failed/
    )
    expect(() => s.settleAcceptance({ decisionId: id, outcome: OUTCOME('not-verified') })).toThrow(
      /evidence-passed cannot become not-verified/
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

describe('settleConclusion', () => {
  it('writes the outcome and the full decision in one commit — or neither', () => {
    const { store: s, path } = freshFileLedger()
    const { id } = claim(s)
    // The decision row is the last write; a failure there must take the outcome with it, or the run
    // would carry a conclusion its decision never recorded (design §2.1).
    const db = new SyncDatabase(path)
    try {
      db.exec(
        "CREATE TRIGGER refuse_decision BEFORE UPDATE ON steward_decisions BEGIN SELECT RAISE(ABORT, 'disk full'); END"
      )
    } finally {
      db.close()
    }

    expect(() =>
      s.settleConclusion({
        decisionId: id,
        outcome: OUTCOME('evidence-passed'),
        decision: {
          rule: 'accept-report',
          verdictKind: 'accept',
          reason: 'the report and the evidence agree',
          producedJson: null,
          snapshotJson: '{}',
          snapshotDigest: 'd',
          ruleVersion: 1
        }
      })
    ).toThrow(/disk full/)

    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('r1')).toBeNull()
  })

  it('refuses a rule or verdict outside the enum, before either write', () => {
    const s = makeStore()
    const { id } = claim(s)
    const decision = {
      rule: 'accept-report' as const,
      verdictKind: 'accept' as const,
      reason: '',
      producedJson: null,
      snapshotJson: '{}',
      snapshotDigest: 'd',
      ruleVersion: 1
    }

    // One conclusion, two entrances: the checks `settleDecision` makes cannot be skipped here.
    expect(() =>
      s.settleConclusion({
        decisionId: id,
        outcome: OUTCOME('evidence-passed'),
        decision: { ...decision, rule: 'made-up' as never }
      })
    ).toThrow(/rule/)
    expect(() =>
      s.settleConclusion({
        decisionId: id,
        outcome: OUTCOME('evidence-passed'),
        decision: { ...decision, verdictKind: 'maybe' as never }
      })
    ).toThrow(/verdict/)

    expect(s.getDecision(id)?.stage).toBe('pending')
    expect(s.getOutcome('r1')).toBeNull()
  })
})

describe('releaseOriginClaimForRun (M5 §4.8)', () => {
  it('drops the claim the run holds and leaves every other claim alone', () => {
    const s = makeStore()
    const lookDecision = claim(s, 'm-look')
    const look = s.beginAttemptRun({
      decisionId: lookDecision.id,
      taskId: 't-look',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude',
      originKey: 'look:p1:2026-12-09'
    })
    const githubDecision = claim(s, 'm-github')
    s.beginAttemptRun({
      decisionId: githubDecision.id,
      taskId: 't-github',
      projectId: 'p1',
      goal: 'g',
      acceptanceJson: '{}',
      attemptOf: null,
      worktreeId: 'w1',
      cwd: '/w',
      agentArgs: '',
      agentEnv: '{}',
      launchCommand: 'claude',
      originKey: 'gh:github.com:acme/app:issue:12'
    })
    expect(s.hasOriginClaim('p1', 'look:p1:2026-12-09')).toBe(true)

    s.releaseOriginClaimForRun(look.runId)

    expect(s.hasOriginClaim('p1', 'look:p1:2026-12-09')).toBe(false)
    expect(s.hasOriginClaim('p1', 'gh:github.com:acme/app:issue:12')).toBe(true)
  })
})
