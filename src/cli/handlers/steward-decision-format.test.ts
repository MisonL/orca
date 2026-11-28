import { describe, expect, it } from 'vitest'
import { snapshotDigestOf } from '../../shared/steward-m3-digest'
import type { ProducedJson, StewardDecision } from '../../shared/steward-m3-types'
import {
  ALLOWED_PRODUCED_PATHS,
  SENSITIVE_PLACEHOLDER,
  UNMASKED_SNAPSHOT_NOTICE,
  formatDecisionLine,
  formatDecisions,
  formatVerifyReport,
  toDecisionView,
  verifySnapshot
} from './steward-decision-format'

const SECRET = 'AKIA-SECRET-1234'
const SNAPSHOT = JSON.stringify({ message: `rotate ${SECRET}`, now: 1 })

function decision(over: Partial<StewardDecision> = {}): StewardDecision {
  return {
    id: 7,
    at: 1_760_000_000_000,
    projectId: 'project-1',
    taskId: 'task-1',
    runId: 'run-1',
    triggerId: 'message:m1',
    stage: 'applied',
    rule: 'dispatch-task',
    verdict: { kind: 'dispatch', reason: `the goal says ${SECRET}` },
    input: { message: `please ${SECRET}`, runIds: ['run-1'], taskIds: ['task-1'] },
    produced: {
      dispatch: {
        runId: 'run-1',
        taskId: 'task-1',
        goal: `rotate ${SECRET}`,
        readonly: false,
        agent: 'claude',
        worktreeId: 'repo::/repo',
        permission: { requested: 'standard', effective: 'acceptEdits', enforced: false },
        acceptance: { criteria: [`no ${SECRET}`], readonly: false }
      }
    },
    snapshotJson: SNAPSHOT,
    snapshotDigest: snapshotDigestOf(SNAPSHOT),
    ruleVersion: 1,
    // This fixture stands in for a pre-v9 row; the formatter only reads what it prints.
    triggerJson: null,
    draftJson: null,
    draftDigest: null,
    ...over
  }
}

describe('toDecisionView', () => {
  it('masks every text the design names and keeps the facts a replay needs', () => {
    const view = toDecisionView(decision(), false)

    expect(view.input.message).toBe(SENSITIVE_PLACEHOLDER)
    expect(view.verdict.reason).toBe(SENSITIVE_PLACEHOLDER)
    const dispatch = view.produced?.dispatch as unknown as {
      goal: string
      acceptance: { criteria: string[] }
    }
    expect(dispatch.goal).toBe(SENSITIVE_PLACEHOLDER)
    expect(dispatch.acceptance.criteria).toEqual([SENSITIVE_PLACEHOLDER])
    // Ids, the verdict kind and the digest are what a person replays the judgement with.
    expect(view).toMatchObject({
      id: 7,
      at: 1_760_000_000_000,
      projectId: 'project-1',
      taskId: 'task-1',
      runId: 'run-1',
      triggerId: 'message:m1',
      stage: 'applied',
      rule: 'dispatch-task',
      verdict: { kind: 'dispatch' },
      input: { runIds: ['run-1'], taskIds: ['task-1'] },
      snapshotDigest: snapshotDigestOf(SNAPSHOT),
      ruleVersion: 1
    })
    expect(JSON.stringify(view)).not.toContain(SECRET)
    // The snapshot copy is a `--verify` artefact, never part of the listing.
    expect(view).not.toHaveProperty('snapshotJson')
  })

  it('prints the recorded text verbatim with includeSensitive', () => {
    const view = toDecisionView(decision(), true)

    expect(view.input.message).toBe(`please ${SECRET}`)
    expect(view.verdict.reason).toBe(`the goal says ${SECRET}`)
    expect(JSON.stringify(view)).toContain(SECRET)
    expect(JSON.stringify(view)).not.toContain(SENSITIVE_PLACEHOLDER)
  })

  it('carries the veto as a fact even when the reason is masked', () => {
    expect(toDecisionView(decision(), false).vetoed).toBe(false)
    const vetoed = toDecisionView(
      decision({
        verdict: { kind: 'escalate', reason: 'a person vetoed the dispatch-task rule for task t1' }
      }),
      false
    )
    expect(vetoed.vetoed).toBe(true)
    // The recorded text is still masked; only the boolean crosses the mask.
    expect(vetoed.verdict.reason).toBe(SENSITIVE_PLACEHOLDER)
    expect(
      toDecisionView(decision({ verdict: { kind: 'escalate', reason: 'no criteria' } }), true)
        .vetoed
    ).toBe(false)
  })

  it('leaves an empty reason empty: there is no text to hide', () => {
    const view = toDecisionView(decision({ verdict: { kind: 'wait', reason: '' } }), false)

    expect(view.verdict.reason).toBe('')
  })

  it('leaves a produced record without recorded text alone', () => {
    const view = toDecisionView(
      decision({ produced: { escalation: { projectEventId: 3, kind: 'router-error' } } }),
      false
    )

    expect(view.produced).toEqual({ escalation: { projectEventId: 3, kind: 'router-error' } })
    expect(toDecisionView(decision({ produced: null }), false).produced).toBeNull()
  })

  it('keeps the task a queued hand-off is about, which the taskId column cannot carry', () => {
    // A tick claims no task, so the decision's own `taskId` is null: the produced record is the only
    // place the subject lives, and masking it would hide a fact rather than protect a prompt.
    const view = toDecisionView(
      decision({ taskId: null, produced: { taskId: 't1', consumedQueue: 't1' } }),
      false
    )

    expect(view.taskId).toBeNull()
    expect(view.produced).toEqual({ taskId: 't1', consumedQueue: 't1' })
  })

  it('masks every string leaf outside the fact whitelist, whatever shape produced takes', () => {
    const view = toDecisionView(
      decision({
        produced: {
          dispatch: { goal: `rotate ${SECRET}` },
          outcome: 'evidence-passed',
          unknownField: `leaked ${SECRET}`,
          escalation: { projectEventId: 3, kind: 'router-error' }
        } as never
      }),
      false
    )

    const produced = view.produced as unknown as Record<string, unknown>
    // Only the whitelisted facts survive verbatim…
    expect(produced.outcome).toBe('evidence-passed')
    expect(produced.escalation).toEqual({ projectEventId: 3, kind: 'router-error' })
    // …and a field nobody anticipated is masked rather than printed.
    expect(produced.unknownField).toBe(SENSITIVE_PLACEHOLDER)
    expect((produced.dispatch as { goal: string }).goal).toBe(SENSITIVE_PLACEHOLDER)
    expect(JSON.stringify(view)).not.toContain(SECRET)
    expect(ALLOWED_PRODUCED_PATHS).toEqual(
      expect.arrayContaining([
        'dispatch.permission.effective',
        'dispatch.agent',
        'dispatch.worktreeId'
      ])
    )
  })

  it('keeps the dispatch facts, permission included, visible and masks the text beside them', () => {
    // A path the type does not know: masking walks whatever the ledger holds, older and newer rows alike.
    const dispatchWithUnknownPath: NonNullable<ProducedJson['dispatch']> & { note: string } = {
      runId: 'run-1',
      taskId: 'task-1',
      goal: `rotate ${SECRET}`,
      readonly: true,
      agent: 'claude',
      worktreeId: 'repo::/repo',
      permission: { requested: 'standard', effective: 'default', enforced: false },
      acceptance: { criteria: [`no ${SECRET}`], readonly: true },
      note: `remember ${SECRET}`
    }
    const view = toDecisionView(
      decision({
        produced: {
          dispatch: dispatchWithUnknownPath
        }
      }),
      false
    )

    const produced = view.produced as unknown as {
      dispatch: Record<string, unknown> & {
        permission: Record<string, unknown>
        acceptance: { criteria: string[]; readonly: boolean }
      }
    }
    // §8-6: the permission actually in force is a fact, and it travels with the dispatch's own facts.
    expect(produced.dispatch.permission).toEqual({
      requested: 'standard',
      effective: 'default',
      enforced: false
    })
    expect(produced.dispatch.agent).toBe('claude')
    expect(produced.dispatch.worktreeId).toBe('repo::/repo')
    expect(produced.dispatch.runId).toBe('run-1')
    // Everything else in the same object is text: the goal, a criterion, and a path nobody listed.
    expect(produced.dispatch.goal).toBe(SENSITIVE_PLACEHOLDER)
    expect(produced.dispatch.acceptance).toEqual({
      criteria: [SENSITIVE_PLACEHOLDER],
      readonly: true
    })
    expect(produced.dispatch.note).toBe(SENSITIVE_PLACEHOLDER)
    expect(JSON.stringify(view)).not.toContain(SECRET)
  })
})

describe('verifySnapshot', () => {
  it('matches the recomputed digest against the recorded one', () => {
    expect(verifySnapshot(decision())).toEqual({ matched: true, reason: null })
  })

  it('reports a snapshot edited after the fact as a content change', () => {
    expect(verifySnapshot(decision({ snapshotJson: `${SNAPSHOT} ` }))).toEqual({
      matched: false,
      reason: 'content-changed'
    })
  })

  it('names a ledger that recorded no digest instead of calling it a content change', () => {
    const missing = decision()
    ;(missing as { snapshotDigest: unknown }).snapshotDigest = null
    expect(verifySnapshot(missing)).toEqual({ matched: false, reason: 'missing-digest' })
    expect(verifySnapshot(decision({ snapshotDigest: '' }))).toEqual({
      matched: false,
      reason: 'missing-digest'
    })
  })

  it('names a digest that is not sha256 hex rather than comparing it', () => {
    expect(verifySnapshot(decision({ snapshotDigest: 'abc' }))).toEqual({
      matched: false,
      reason: 'malformed-digest'
    })
  })

  it('folds case: an upper-cased digest still names the same bytes', () => {
    const digest = snapshotDigestOf(SNAPSHOT).toUpperCase()

    expect(verifySnapshot(decision({ snapshotDigest: digest }))).toEqual({
      matched: true,
      reason: null
    })
  })
})

describe('human formatting', () => {
  it('names the decision and never echoes the recorded text', () => {
    const line = formatDecisionLine(toDecisionView(decision(), false))

    expect(line).toContain('7')
    expect(line).toContain('dispatch-task')
    expect(line).toContain('applied')
    expect(line).toContain('task task-1')
    expect(line).toContain('trigger message:m1')
    expect(line).toContain('已隐藏')
    expect(line).not.toContain(SECRET)
  })

  it('says so when the ledger holds no decision', () => {
    expect(formatDecisions([], '/tmp/ledger.db')).toBe(
      'No steward decisions recorded.\nledger: /tmp/ledger.db'
    )
  })

  it('prints the verdict and the complete snapshot for --verify', () => {
    const report = formatVerifyReport(
      decision(),
      { matched: false, reason: 'content-changed' },
      '/tmp/ledger.db'
    )

    // §5: the first line announces that what follows is not masked.
    expect(report.split('\n')[0]).toBe(UNMASKED_SNAPSHOT_NOTICE)
    expect(report).toContain('mismatched')
    expect(report).toContain('content-changed')
    expect(report).toContain(SNAPSHOT)
    expect(report).toContain('ledger: /tmp/ledger.db')
  })
})
