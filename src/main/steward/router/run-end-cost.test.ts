/**
 * Writing a run's bill at its end (M4 §9), before anyone judges it: only an exit that proves the
 * attempt ended is a bill, an unavailable reading records nothing, and a failed lookup never holds
 * the judgement.
 */
import { describe, expect, it, vi } from 'vitest'
import type { LedgerStore } from '../ledger/store'
import type { StewardRunSummary } from '../ledger/types'
import * as s from './runner.test-support'
import { recordRunCostAtEnd } from './run-end-cost'

const exited = { id: 'pty-1', code: 0, cause: { kind: 'exited', exitCode: 0 } } as const
const signaled = { id: 'pty-1', code: 0, cause: { kind: 'signaled', signal: 15 } } as const

function seed(): { store: LedgerStore; run: StewardRunSummary } {
  const store = s.makeStore()
  s.seedRunningRun(store, { runId: 'run-1', taskId: 't1', lastEventAt: s.NOW })
  const run = store.getRun('run-1')
  if (run === null) {
    throw new Error('the seed wrote no run')
  }
  return { store, run: { ...run, projectId: 'p1', updatedAt: s.NOW, handled: false } }
}

describe('recordRunCostAtEnd', () => {
  it('writes the attributed cost as a session row', async () => {
    const { store, run } = seed()

    await recordRunCostAtEnd(store, run, exited, async () => ({
      status: 'known',
      provider: 'claude',
      inputTokens: 10,
      outputTokens: 5,
      estimatedCostUsd: 0.25
    }))

    expect(store.getRunCost('run-1')).toMatchObject({
      provider: 'claude',
      inputTokens: 10,
      outputTokens: 5,
      estimatedUsd: 0.25,
      source: 'session'
    })
  })

  it('writes nothing for an unavailable reading', async () => {
    const { store, run } = seed()

    await recordRunCostAtEnd(store, run, exited, async () => ({
      status: 'unavailable',
      provider: 'claude',
      inputTokens: null,
      outputTokens: null,
      estimatedCostUsd: null
    }))

    // Mutation: write an unavailable reading as a zero-dollar row → the day is charged nothing.
    expect(store.getRunCost('run-1')).toBeNull()
  })

  it('does not price a signaled exit, whose run is still open and still spending', async () => {
    const { store, run } = seed()
    const lookup = vi.fn(async () => ({
      status: 'known' as const,
      provider: 'claude',
      inputTokens: 1,
      outputTokens: 1,
      estimatedCostUsd: 1
    }))

    await recordRunCostAtEnd(store, run, signaled, lookup)

    // Mutation: price every exit → a resumed session's later ending keeps this partial bill.
    expect(lookup).not.toHaveBeenCalled()
    expect(store.getRunCost('run-1')).toBeNull()
  })

  it('swallows a failed lookup: the run is still judged, at its estimate', async () => {
    const { store, run } = seed()

    await expect(
      recordRunCostAtEnd(store, run, exited, async () => {
        throw new Error('scan down')
      })
    ).resolves.toBeUndefined()
    expect(store.getRunCost('run-1')).toBeNull()
  })
})

describe('recordRunCostAtEnd leaves the reason an unpriced run had no bill (Q-M5-9)', () => {
  it('records the unavailable reason and says it in the log', async () => {
    const { store, run } = seed()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    await recordRunCostAtEnd(store, run, exited, async () => ({
      status: 'unavailable',
      provider: 'claude',
      inputTokens: null,
      outputTokens: null,
      estimatedCostUsd: null,
      unavailableReason: 'usage_not_enabled'
    }))

    // Mutation: drop the marker call → the ledger again says nothing about why no row was written.
    expect(store.costUnavailable()).toEqual({
      reason: 'usage_not_enabled',
      runId: 'run-1',
      at: expect.any(Number)
    })
    expect(info).toHaveBeenCalledWith(expect.stringContaining('usage_not_enabled'))
    expect(info).toHaveBeenCalledWith(expect.stringContaining('run-1'))
    info.mockRestore()
  })

  it('calls a lookup that answered nothing unattributed, not a made-up reason', async () => {
    const { store, run } = seed()
    vi.spyOn(console, 'info').mockImplementation(() => {})

    await recordRunCostAtEnd(store, run, exited, async () => null)

    expect(store.costUnavailable()).toMatchObject({ reason: 'unattributed', runId: 'run-1' })
    vi.restoreAllMocks()
  })

  it('says unnamed when a reading came back with no gate named on it', async () => {
    const { store, run } = seed()
    vi.spyOn(console, 'info').mockImplementation(() => {})

    await recordRunCostAtEnd(store, run, exited, async () => ({
      status: 'known',
      provider: null,
      inputTokens: 10,
      outputTokens: 5,
      estimatedCostUsd: null
    }))

    // Mutation: fall back to `provider`, or to the run id, as the reason → the marker quotes a thing
    // the host never answered.
    expect(store.costUnavailable()).toMatchObject({ reason: 'unnamed', runId: 'run-1' })
    vi.restoreAllMocks()
  })

  it('leaves the marker alone when the reading was priced', async () => {
    const { store, run } = seed()
    store.noteCostUnavailable({ reason: 'usage_not_enabled', runId: 'run-0' }, 5)

    await recordRunCostAtEnd(store, run, exited, async () => ({
      status: 'known',
      provider: 'claude',
      inputTokens: 10,
      outputTokens: 5,
      estimatedCostUsd: 0.25
    }))

    // Mutation: write the marker on every ending → a priced run claims the last failure as its own.
    expect(store.costUnavailable()).toMatchObject({ runId: 'run-0' })
  })

  it('keeps the judgement coming when the marker itself fails', async () => {
    const { store, run } = seed()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(store, 'noteCostUnavailable').mockImplementation(() => {
      throw new Error('ledger busy')
    })

    await expect(
      recordRunCostAtEnd(store, run, exited, async () => ({
        status: 'unavailable',
        provider: 'claude',
        inputTokens: null,
        outputTokens: null,
        estimatedCostUsd: null
      }))
    ).resolves.toBeUndefined()
    vi.restoreAllMocks()
  })
})
