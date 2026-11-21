/**
 * The row an attributed usage reading produces (M4 §9). The rules pinned here are the ones that
 * would mis-charge the day: an unavailable reading must record nothing (zero would settle the run at
 * zero), and a known session without a price must keep its tokens while leaving the dollars null.
 */
import { describe, expect, it } from 'vitest'
import { runCostOfUsage, type AgentRunUsage } from './run-cost-from-usage'

const known: AgentRunUsage = {
  status: 'known',
  provider: 'claude',
  inputTokens: 120,
  outputTokens: 30,
  estimatedCostUsd: 0.42
}

describe('runCostOfUsage', () => {
  it('records a known reading as a session-sourced row', () => {
    expect(runCostOfUsage('run-1', known, 7)).toEqual({
      runId: 'run-1',
      provider: 'claude',
      inputTokens: 120,
      outputTokens: 30,
      estimatedUsd: 0.42,
      source: 'session',
      at: 7
    })
  })

  it('keeps the tokens of an unpriced session and leaves its dollars null', () => {
    // Mutation: coerce a null price to zero → settlement would actually charge it, and the day
    // loses the reservation's round-towards-refusing answer.
    expect(runCostOfUsage('run-1', { ...known, estimatedCostUsd: null }, 7)).toMatchObject({
      inputTokens: 120,
      outputTokens: 30,
      estimatedUsd: null,
      source: 'session'
    })
  })

  it('treats a missing token count as zero, never as NaN', () => {
    expect(
      runCostOfUsage('run-1', { ...known, inputTokens: null, outputTokens: null }, 7)
    ).toMatchObject({ inputTokens: 0, outputTokens: 0 })
  })

  it('records nothing for an unavailable reading, which would settle the run at zero', () => {
    // Mutation: drop the status guard → the row says the run cost $0 and settlement trusts it.
    expect(runCostOfUsage('run-1', { ...known, status: 'unavailable' }, 7)).toBeNull()
  })

  it('records nothing when the reading names no provider', () => {
    expect(runCostOfUsage('run-1', { ...known, provider: null }, 7)).toBeNull()
  })
})
