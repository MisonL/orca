import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Like `steward suggest`, the queue read answers from the ledger file and never contacts a runtime.
vi.mock('../runtime-client', async () => {
  class RuntimeClient {
    call = vi.fn()
    getCliStatus = vi.fn()
    openOrca = vi.fn()
  }

  const { RuntimeClientError, RuntimeRpcFailureError } = await import('../runtime/types.js')
  return { RuntimeClient, RuntimeClientError, RuntimeRpcFailureError }
})

import type { HandlerContext } from '../dispatch'
import { RuntimeClient } from '../runtime-client'
import { LEDGER_FILE_NAME, openLedger, type LedgerStore } from '../../main/steward/ledger/store'
import { STEWARD_RUN_ENV } from '../../main/steward/ledger/record-launch'
import { STEWARD_HANDLERS } from './steward'

/**
 * `orca steward ledger suggestions` (M5 §4.12, Q-M5-8 ①): the supported queue read a look uses
 * instead of opening `steward-ledger.db` with sqlite itself. It names one project's open keys and the
 * dismissed ones inside the 30-day window, reads a snapshot copy, and writes nothing.
 */

const USER_DATA_ENV = 'ORCA_USER_DATA_PATH'
const previousUserDataPath = process.env[USER_DATA_ENV]
const previousRun = process.env[STEWARD_RUN_ENV]
const previousExitCode = process.exitCode
const directories: string[] = []
let userDataPath = ''
let stdout: string[] = []
let stderr: string[] = []

function withLedger<T>(read: (store: LedgerStore) => T): T {
  const store = openLedger(join(userDataPath, LEDGER_FILE_NAME))
  try {
    return read(store)
  } finally {
    store.close()
  }
}

/** A look run with two open suggestions and one dismissed. */
function seedQueue(): void {
  withLedger((store) => {
    store.upsertProject({ id: 'p1', worktreeId: 'w1', kind: 'git', permissionLevel: 'standard' })
    store.createTask({
      id: 't1',
      projectId: 'p1',
      goal: 'the daily read-only look',
      acceptance: '{}',
      source: 'look-around'
    })
    store.startRun({
      id: 'r1',
      taskId: 't1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w'
    })
    const first = store.suggestForRun({
      taskId: 't1',
      runId: 'r1',
      title: 'flake in build',
      why: 'the build failed twice',
      ask: 'fix the retry loop',
      link: 'https://github.com/acme/app/actions',
      now: 1_700_000_000_000
    })
    store.suggestForRun({
      taskId: 't1',
      runId: 'r1',
      title: 'stale docs',
      why: 'the setup page names a removed flag',
      ask: 'update the page',
      link: null,
      now: 1_700_000_001_000
    })
    store.suggestForRun({
      taskId: 't1',
      runId: 'r1',
      title: 'untracked scratch dir',
      why: 'the worktree carries a directory nothing ignores',
      ask: 'add it to .gitignore',
      link: null,
      now: 1_700_000_001_500
    })
    if (!first.written) {
      throw new Error('the seed wrote no suggestion')
    }
    store.dismissSuggestion('p1', first.id, 1_700_000_002_000, 'already tracked elsewhere')
  })
}

async function run(
  flags: Record<string, string | boolean> = {},
  over: { json?: boolean } = {}
): Promise<number | undefined> {
  process.exitCode = undefined
  const ctx: HandlerContext = {
    flags: new Map(Object.entries(flags)),
    client: new RuntimeClient(userDataPath),
    cwd: userDataPath,
    json: over.json ?? false,
    rawArgs: []
  }
  await STEWARD_HANDLERS['steward ledger suggestions'](ctx)
  return process.exitCode
}

beforeEach(() => {
  userDataPath = mkdtempSync(join(tmpdir(), 'steward-suggestions-data-'))
  directories.push(userDataPath)
  process.env[USER_DATA_ENV] = userDataPath
  delete process.env[STEWARD_RUN_ENV]
  stdout = []
  stderr = []
  process.exitCode = undefined
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    stdout.push(String(line))
  })
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    stderr.push(String(line))
  })
  seedQueue()
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
  if (previousUserDataPath === undefined) {
    delete process.env[USER_DATA_ENV]
  } else {
    process.env[USER_DATA_ENV] = previousUserDataPath
  }
  if (previousRun === undefined) {
    delete process.env[STEWARD_RUN_ENV]
  } else {
    process.env[STEWARD_RUN_ENV] = previousRun
  }
  process.exitCode = previousExitCode
})

describe('orca steward ledger suggestions', () => {
  it('names the run’s project and lists open and dismissed keys', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    expect(await run()).toBeUndefined()
    const text = stdout.join('\n')
    expect(text).toContain('p1: 2 open, 1 dismissed')
    expect(text).toContain('flake in build')
    expect(text).toContain('stale docs')
    expect(text).toContain('dismissed')
  })

  it('takes --project when the environment names no run', async () => {
    expect(await run({ project: 'p1' })).toBeUndefined()
    expect(stdout.join('\n')).toContain('p1: 2 open, 1 dismissed')
  })

  it('prints the same rows as JSON on request', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    await run({}, { json: true })
    const parsed = JSON.parse(stdout.join('')) as {
      projectId: string
      open: { key: string; status: string }[]
      dismissed: { key: string; status: string; resolvedAt: number | null }[]
    }
    expect(parsed.projectId).toBe('p1')
    expect(parsed.open).toHaveLength(2)
    expect(parsed.dismissed).toHaveLength(1)
    expect(parsed.dismissed[0].status).toBe('dismissed')
    expect(parsed.dismissed[0].resolvedAt).toBe(1_700_000_002_000)
  })

  it('reads without writing: the queue and the event rows come back unchanged', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    const before = withLedger((store) => ({
      open: store.listSuggestions('p1').length,
      events: store.listProjectEvents('p1').length
    }))
    await run()
    const after = withLedger((store) => ({
      open: store.listSuggestions('p1').length,
      events: store.listProjectEvents('p1').length
    }))
    // Mutation: let the read record a command event or touch a row → the counts move.
    expect(after).toEqual(before)
  })

  it('refuses, and reads nothing, when neither --project nor a run names a project', async () => {
    expect(await run()).toBe(2)
    expect(stdout).toHaveLength(0)
    expect(stderr.join('\n')).toContain('--project')
  })

  it('refuses a run the ledger does not hold', async () => {
    process.env[STEWARD_RUN_ENV] = 'ghost-run'
    expect(await run()).toBe(2)
    expect(stderr.join('\n')).toContain('not in the ledger')
  })

  it('lists nothing for a named project when there is no ledger yet', async () => {
    rmSync(join(userDataPath, LEDGER_FILE_NAME), { force: true })
    expect(existsSync(join(userDataPath, LEDGER_FILE_NAME))).toBe(false)
    expect(await run({ project: 'p9' })).toBeUndefined()
    expect(stdout.join('\n')).toContain('p9: 0 open, 0 dismissed')
  })

  it('has not loosened the write command: an unknown flag on `suggest` still exits 2 and writes 0', async () => {
    // A-M5-16 ③ — the read joins the surface; the refusal behaviour of `steward suggest` stays put.
    process.env[STEWARD_RUN_ENV] = 'r1'
    process.exitCode = undefined
    const before = withLedger((store) => store.listSuggestions('p1').length)
    const ctx: HandlerContext = {
      flags: new Map([['list', true]]),
      client: new RuntimeClient(userDataPath),
      cwd: userDataPath,
      json: false,
      rawArgs: []
    }
    await STEWARD_HANDLERS['steward suggest'](ctx)
    expect(process.exitCode).toBe(2)
    expect(withLedger((store) => store.listSuggestions('p1').length)).toBe(before)
  })
})
