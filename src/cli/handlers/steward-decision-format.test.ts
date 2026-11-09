import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { StewardDecision } from '../../shared/steward-m3-types'
import {
  SENSITIVE_PLACEHOLDER,
  formatDecisionLine,
  formatDecisions,
  formatVerifyReport,
  snapshotDigestOf,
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
        permission: 'standard',
        acceptance: { criteria: [`no ${SECRET}`], readonly: false }
      }
    },
    snapshotJson: SNAPSHOT,
    snapshotDigest: snapshotDigestOf(SNAPSHOT),
    ruleVersion: 1,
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

  it('leaves an empty reason empty: there is no text to hide', () => {
    const view = toDecisionView(decision({ verdict: { kind: 'wait', reason: '' } }), false)

    expect(view.verdict.reason).toBe('')
  })

  it('leaves a produced record without a dispatch alone', () => {
    const view = toDecisionView(
      decision({ produced: { escalation: { projectEventId: 3, kind: 'router-error' } } }),
      false
    )

    expect(view.produced).toEqual({ escalation: { projectEventId: 3, kind: 'router-error' } })
    expect(toDecisionView(decision({ produced: null }), false).produced).toBeNull()
  })
})

describe('snapshotDigestOf', () => {
  it('is sha256 hex of the stored string, the same digest the router settles with', () => {
    expect(snapshotDigestOf(SNAPSHOT)).toBe(
      createHash('sha256').update(SNAPSHOT, 'utf8').digest('hex')
    )
    expect(snapshotDigestOf(SNAPSHOT)).toMatch(/^[a-f0-9]{64}$/)
  })
})

describe('verifySnapshot', () => {
  it('matches the recomputed digest against the recorded one', () => {
    expect(verifySnapshot(decision())).toBe('matched')
  })

  it('reports a snapshot edited after the fact as mismatched', () => {
    expect(verifySnapshot(decision({ snapshotJson: `${SNAPSHOT} ` }))).toBe('mismatched')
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
    const report = formatVerifyReport(decision(), 'mismatched', '/tmp/ledger.db')

    expect(report).toContain('mismatched')
    expect(report).toContain(SNAPSHOT)
    expect(report).toContain('ledger: /tmp/ledger.db')
  })
})
