import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The listing answers from the ledger file alone; keep the runtime client out of the import graph.
vi.mock('../runtime-client', async () => {
  class RuntimeClient {
    call = vi.fn()
    getCliStatus = vi.fn()
    openOrca = vi.fn()
  }

  const { RuntimeClientError, RuntimeRpcFailureError } = await import('../runtime/types.js')
  return { RuntimeClient, RuntimeClientError, RuntimeRpcFailureError }
})

import { main } from '../index'
import { LEDGER_FILE_NAME, openLedger } from '../../main/steward/ledger/store'

/**
 * D-M5-17 (M5 §4.14): the cost marker's read exit. Split out of `steward.test.ts` because that file
 * is at the repo's 800-line test budget; the listing tests that stay there cover the same command.
 */

const temporaryDirectories: string[] = []
const previousUserDataPath = process.env.ORCA_USER_DATA_PATH
let userDataPath = ''

function ledgerPath(): string {
  return join(userDataPath, LEDGER_FILE_NAME)
}

/** One project, one task, one run — enough for the listing to have something to print beside it. */
function seedRun(id: string): void {
  const store = openLedger(ledgerPath())
  try {
    store.upsertProject({
      id: 'project-1',
      worktreeId: 'repo::/repo',
      kind: 'git',
      permissionLevel: 'standard'
    })
    store.createTask({ id: 'task-1', projectId: 'project-1', goal: 'ship it', acceptance: 'tests' })
    store.startRun({
      id,
      taskId: 'task-1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude --model opus',
      agentCommand: '/opt/bin/claude',
      agentArgs: '--model opus',
      agentEnv: {},
      cwd: '/repo',
      environmentId: '/repo',
      ptyId: `pty-${id}`,
      worktreeId: 'repo::/repo'
    })
  } finally {
    store.close()
  }
}

function seedEmptyLedger(): void {
  const store = openLedger(ledgerPath())
  try {
    store.upsertProject({
      id: 'project-1',
      worktreeId: 'repo::/repo',
      kind: 'git',
      permissionLevel: 'standard'
    })
  } finally {
    store.close()
  }
}

function noteUnpriced(reason: string, runId: string, at: number): void {
  const store = openLedger(ledgerPath())
  try {
    store.noteCostUnavailable({ reason, runId }, at)
  } finally {
    store.close()
  }
}

function printed(index: number): string {
  return String(vi.mocked(console.log).mock.calls[index]?.[0])
}

beforeEach(() => {
  userDataPath = mkdtempSync(join(tmpdir(), 'steward-cli-cost-'))
  temporaryDirectories.push(userDataPath)
  process.env.ORCA_USER_DATA_PATH = userDataPath
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  process.exitCode = undefined
})

afterEach(() => {
  vi.restoreAllMocks()
  if (previousUserDataPath === undefined) {
    delete process.env.ORCA_USER_DATA_PATH
  } else {
    process.env.ORCA_USER_DATA_PATH = previousUserDataPath
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('orca steward ledger list and the unpriced marker', () => {
  it('carries the last unpriced ending, so “why is this day all estimates” needs no sqlite', async () => {
    seedRun('run-open')
    noteUnpriced('usage_not_enabled', 'run-open', 1_790_000_000_000)

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')
    expect(JSON.parse(printed(0)).costUnavailable).toEqual({
      reason: 'usage_not_enabled',
      runId: 'run-open',
      at: 1_790_000_000_000
    })

    await main(['steward', 'ledger', 'list'], '/tmp/repo')
    expect(printed(1)).toContain(
      'unpriced: usage_not_enabled (run run-open, 2026-09-21T14:13:20.000Z)'
    )
  })

  it('prints the unpriced line in the no-runs branch too, where nothing else names it', async () => {
    seedEmptyLedger()
    noteUnpriced('usage_not_enabled', 'run-x', 1_790_000_000_000)

    await main(['steward', 'ledger', 'list'], '/tmp/repo')
    // Mutation: format the marker only in the branch that has rows → an empty day hides the reason.
    expect(printed(0)).toBe(
      `No steward runs recorded.\nunpriced: usage_not_enabled (run run-x, 2026-09-21T14:13:20.000Z)\nledger: ${ledgerPath()}`
    )
  })

  it('keeps listing when the stored marker names an instant no clock can show', async () => {
    seedRun('run-open')
    noteUnpriced('scan_failed', 'run-open', 1e18)

    // Mutation: call toISOString unconditionally → the whole listing throws on one corrupt row.
    await main(['steward', 'ledger', 'list'], '/tmp/repo')
    expect(printed(0)).toContain('unpriced: scan_failed (run run-open, unknown)')
    expect(process.exitCode).toBeUndefined()
  })
})
