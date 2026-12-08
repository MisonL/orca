import { describe, expect, it } from 'vitest'

import { countCardFieldReads, isScannedPath } from './check-card-field-ratchet.mjs'

describe('countCardFieldReads', () => {
  it('counts member, optional-chain and element reads of verdict and produced', () => {
    const src = [
      'const kind = decision.verdict.kind',
      "const silent = decisions.filter((d) => d?.verdict?.kind === 'wait')",
      'const escalated = decision.produced?.escalation?.projectEventId !== eventId',
      "const dispatch = record['produced']['dispatch']",
      'const templated = decision[`produced`]',
      'const fused = left.verdict === right.verdict'
    ].join('\n')
    expect(countCardFieldReads(src)).toBe(7)
  })

  it('does not count object keys, loose identifiers or type positions', () => {
    const src = [
      'const row = { verdict: "accept", produced: null }',
      'const verdictless = verdictText(decision)',
      'const preproduced = summary',
      "type WithDispatch = StewardDecision['produced']"
    ].join('\n')
    expect(countCardFieldReads(src)).toBe(0)
  })
})

describe('isScannedPath', () => {
  it('scans steward view sources but not tests, fixtures or test support', () => {
    expect(isScannedPath('src/renderer/src/components/steward/steward-task-model.ts')).toBe(true)
    expect(isScannedPath('src/renderer/src/components/steward/steward-decisions-cards.ts')).toBe(
      true
    )
    expect(isScannedPath('src/renderer/src/components/steward/steward-decisions-log.test.ts')).toBe(
      false
    )
    expect(
      isScannedPath('src/renderer/src/components/steward/steward-decisions-pane.fixture.tsx')
    ).toBe(false)
    expect(isScannedPath('src/renderer/src/components/steward/eval-world.test-support.ts')).toBe(
      false
    )
    expect(isScannedPath('src/renderer/src/components/other/verdict-thing.ts')).toBe(false)
  })
})
