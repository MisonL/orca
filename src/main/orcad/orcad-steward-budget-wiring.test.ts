/**
 * §9's budget reader through orcad (M4 §6.2): the daemon must hand the router the same profile block
 * the desktop does, or a budget set in the window is unenforced by the host that actually runs work.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../steward/router/router-runtime', () => ({
  startRouterRuntime: vi.fn(() => ({ dispose: vi.fn() }))
}))

import { setLedger } from '../steward/ledger/ledger-singleton'
import { clearRouterActions } from '../steward/router/router-actions'
import { startRouterRuntime } from '../steward/router/router-runtime'
import { installStewardRemoteGateway } from '../runtime/rpc/steward-read-rpc'
import { resetStewardBootForTests } from '../steward/boot'
import { startStewardInOrcad } from './orcad-steward'

const directories: string[] = []
const stops: (() => void)[] = []

function ledgerPath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-orcad-budget-'))
  directories.push(directory)
  return join(directory, 'steward-ledger.db')
}

/** A runtime that answers only what the router's wiring reads before anything runs. */
const runtime = () => ({
  createTerminal: async () => ({ handle: 'h', ptyId: 'p' }),
  closeTerminal: async () => ({ closed: true }),
  createPreAllocatedTerminalHandle: () => 'h',
  getTerminalHandleForPaneKey: () => null
})

beforeEach(() => {
  vi.mocked(startRouterRuntime).mockClear()
})

afterEach(() => {
  for (const stop of stops.splice(0)) {
    try {
      stop()
    } catch {
      // already stopped
    }
  }
  installStewardRemoteGateway(null)
  setLedger(null)
  clearRouterActions()
  resetStewardBootForTests()
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('startStewardInOrcad and §9’s budget reader', () => {
  it('hands the router the profile’s budget block', async () => {
    const settings = {
      getSettings: () => ({ stewardBudget: { enabled: true, estimatedUsdPerAttempt: 3 } })
    }
    const host = await startStewardInOrcad({
      runtime,
      providerReady: Promise.resolve(),
      ledgerPath: ledgerPath(),
      holder: 'orcad-budget',
      pid: process.pid,
      settings,
      boot: { recover: async () => [], probeLive: async () => ({ ids: new Set(), complete: true }) }
    })
    stops.push(() => host.stop())
    expect(host.mode).toBe('owner')
    // Mutation: drop the third argument at the startRouterRuntime call → the daemon spends without the
    // cap the person set, while the desktop enforces it on the same ledger.
    const passed = vi.mocked(startRouterRuntime).mock.calls[0]?.[0]
    expect(passed?.budgetSettings?.()).toEqual({ enabled: true, estimatedUsdPerAttempt: 3 })
  })

  it('starts without a dollar gate when the host has no settings source', async () => {
    const host = await startStewardInOrcad({
      runtime,
      providerReady: Promise.resolve(),
      ledgerPath: ledgerPath(),
      holder: 'orcad-nobudget',
      pid: process.pid,
      boot: { recover: async () => [], probeLive: async () => ({ ids: new Set(), complete: true }) }
    })
    stops.push(() => host.stop())
    expect(vi.mocked(startRouterRuntime).mock.calls[0]?.[0]?.budgetSettings).toBeUndefined()
  })
})
