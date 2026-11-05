import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The steward commands answer from the ledger file and never contact a runtime; keep the client out
// of the import graph so a missing transport cannot fail the test.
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
import { stewardLedgerPath } from './steward'
import { LEDGER_FILE_NAME, openLedger } from '../../main/steward/ledger/store'

const temporaryDirectories: string[] = []
const previousUserDataPath = process.env.ORCA_USER_DATA_PATH
const previousDevRoot = process.env.ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT
let userDataPath = ''

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'steward-cli-'))
  temporaryDirectories.push(directory)
  return directory
}

function ledgerPath(): string {
  return join(userDataPath, LEDGER_FILE_NAME)
}

/** One project, one task, and the runs the caller named, written through the normal write path. */
function seedLedger(runs: { id: string; state?: 'running' | 'needs-human' }[]): void {
  const store = openLedger(ledgerPath())
  try {
    store.upsertProject({
      id: 'project-1',
      worktreeId: 'repo::/repo',
      kind: 'git',
      permissionLevel: 'standard'
    })
    store.createTask({ id: 'task-1', projectId: 'project-1', goal: 'ship it', acceptance: 'tests' })
    for (const { id, state = 'running' } of runs) {
      store.startRun({
        id,
        taskId: 'task-1',
        agent: 'claude',
        providerSessionId: null,
        launchCommand: 'claude --model opus',
        agentArgs: '--model opus',
        cwd: '/repo',
        environmentId: '/repo',
        ptyId: `pty-${id}`,
        worktreeId: 'repo::/repo'
      })
      if (state === 'needs-human') {
        store.finishRun(id, state, Date.now() + 1000)
      }
    }
    store.appendEvent({ runId: runs[0]?.id ?? 'none', kind: 'started', payload: '{"n":1}', at: 5 })
  } finally {
    store.close()
  }
}

function printedJson(callIndex = 0): Record<string, unknown> {
  return JSON.parse(String(vi.mocked(console.log).mock.calls[callIndex]?.[0]))
}

beforeEach(() => {
  userDataPath = temporaryDirectory()
  process.env.ORCA_USER_DATA_PATH = userDataPath
  delete process.env.ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT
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
  if (previousDevRoot === undefined) {
    delete process.env.ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT
  } else {
    process.env.ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT = previousDevRoot
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('stewardLedgerPath', () => {
  it('reads the ledger from the CLI profile, honouring ORCA_USER_DATA_PATH', () => {
    expect(stewardLedgerPath({ ORCA_USER_DATA_PATH: '/tmp/profile' })).toBe(
      join('/tmp/profile', LEDGER_FILE_NAME)
    )
  })

  it('falls back to the dev profile, then to the platform default', () => {
    expect(
      stewardLedgerPath({
        ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT: '1',
        ORCA_DEV_USER_DATA_PATH: '/tmp/orca-dev-custom'
      })
    ).toBe(join('/tmp/orca-dev-custom', LEDGER_FILE_NAME))
    expect(
      stewardLedgerPath({ ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT: '1' }).endsWith(
        join('orca-dev', LEDGER_FILE_NAME)
      )
    ).toBe(true)
    expect(stewardLedgerPath({}).endsWith(join('orca', LEDGER_FILE_NAME))).toBe(true)
  })
})

describe('orca steward ledger list', () => {
  it('prints an empty run list for a missing ledger without creating one', async () => {
    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')

    expect(printedJson()).toEqual({ runs: [] })
    expect(process.exitCode).toBeUndefined()
    expect(existsSync(ledgerPath())).toBe(false)
    expect(readdirSync(userDataPath)).toEqual([])
  })

  it('lists every run, terminal states included, with the ids a script needs', async () => {
    seedLedger([{ id: 'run-open' }, { id: 'run-human', state: 'needs-human' }])

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')

    const runs = printedJson().runs as Record<string, unknown>[]
    expect(runs.map((run) => run.id).sort()).toEqual(['run-human', 'run-open'])
    // needs-human is terminal, so a listing that only showed in-flight runs would lose it entirely.
    expect(runs.find((run) => run.id === 'run-human')?.state).toBe('needs-human')
    expect(runs[0]).toMatchObject({
      projectId: 'project-1',
      taskId: 'task-1',
      ptyId: expect.stringMatching(/^pty-run-/),
      updatedAt: expect.any(Number)
    })
  })

  it('narrows to in-flight runs with --open', async () => {
    seedLedger([{ id: 'run-open' }, { id: 'run-human', state: 'needs-human' }])

    await main(['steward', 'ledger', 'list', '--open', '--json'], '/tmp/repo')

    expect((printedJson().runs as { id: string }[]).map((run) => run.id)).toEqual(['run-open'])
  })

  it('summarises runs for a human, naming the ledger it read', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'list'], '/tmp/repo')

    const output = String(vi.mocked(console.log).mock.calls[0]?.[0])
    expect(output).toContain('run-open  running')
    expect(output).toContain('project project-1')
    expect(output).toContain(`ledger: ${ledgerPath()}`)
  })

  it('says so when the ledger holds nothing, without inventing a file', async () => {
    await main(['steward', 'ledger', 'list'], '/tmp/repo')

    expect(String(vi.mocked(console.log).mock.calls[0]?.[0])).toContain('No steward runs recorded.')
    expect(existsSync(ledgerPath())).toBe(false)
  })

  it('reports an explicit runtime selector instead of silently ignoring it', async () => {
    await main(['steward', 'ledger', 'list', '--environment', 'm4air', '--json'], '/tmp/repo')

    expect(printedJson()).toMatchObject({
      ok: false,
      error: { code: 'invalid_argument' }
    })
    expect(process.exitCode).toBe(1)
  })

  it('reports a ledger it cannot read as steward_ledger_unreadable', async () => {
    writeFileSync(ledgerPath(), 'not a database')

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')

    expect(printedJson()).toMatchObject({
      ok: false,
      error: { code: 'steward_ledger_unreadable' }
    })
    expect(process.exitCode).toBe(1)
  })
})

describe('orca steward ledger show', () => {
  it('shows one run with its most recent events', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'show', 'run-open', '--json'], '/tmp/repo')

    expect(printedJson()).toMatchObject({
      run: { id: 'run-open', state: 'running', projectId: 'project-1', taskId: 'task-1' },
      events: [{ kind: 'started', payload: '{"n":1}', at: 5 }]
    })
  })

  it('reports a run the ledger does not have', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'show', 'run-missing', '--json'], '/tmp/repo')

    expect(printedJson()).toMatchObject({
      ok: false,
      error: { code: 'steward_run_not_found', message: expect.stringContaining('run-missing') }
    })
    expect(process.exitCode).toBe(1)
  })

  it('reports a missing ledger rather than creating one', async () => {
    await main(['steward', 'ledger', 'show', 'run-open', '--json'], '/tmp/repo')

    expect(printedJson()).toMatchObject({
      ok: false,
      error: { code: 'steward_ledger_missing' }
    })
    expect(existsSync(ledgerPath())).toBe(false)
  })

  it('requires a run id', async () => {
    await main(['steward', 'ledger', 'show', '--json'], '/tmp/repo')

    expect(printedJson()).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })
    expect(process.exitCode).toBe(1)
  })

  it('prints the run and its events for a human', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'show', 'run-open'], '/tmp/repo')

    const output = String(vi.mocked(console.log).mock.calls[0]?.[0])
    expect(output).toContain('run-open  running')
    expect(output).toContain('launch claude --model opus')
    expect(output).toContain('started  {"n":1}')
  })
})
