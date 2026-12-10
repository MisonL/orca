import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The suggest command answers from the ledger file and never contacts a runtime; keep the client out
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

import type { HandlerContext } from '../dispatch'
import { RuntimeClient } from '../runtime-client'
import { LEDGER_FILE_NAME, openLedger, type LedgerStore } from '../../main/steward/ledger/store'
import { STEWARD_RUN_ENV, STEWARD_TASK_ENV } from '../../main/steward/ledger/record-launch'
import { STEWARD_HANDLERS } from './steward'

/**
 * `orca steward suggest` (M5 §4.7) is the worker-side half of a look: it locates its run through the
 * environment a dispatch writes into the terminal, and writes one suggestion through the store's
 * single transaction. Exercised through the steward handler table — the path `main` dispatches to —
 * against a real ledger file, with the refusal reasons read from stderr.
 */

const USER_DATA_ENV = 'ORCA_USER_DATA_PATH'
const previousUserDataPath = process.env[USER_DATA_ENV]
const previousRun = process.env[STEWARD_RUN_ENV]
const previousTask = process.env[STEWARD_TASK_ENV]
const previousExitCode = process.exitCode
const temporaryDirectories: string[] = []
let userDataPath = ''
let stdout: string[] = []
let stderr: string[] = []

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function ledgerPath(): string {
  return join(userDataPath, LEDGER_FILE_NAME)
}

function withLedger<T>(read: (store: LedgerStore) => T): T {
  const store = openLedger(ledgerPath())
  try {
    return read(store)
  } finally {
    store.close()
  }
}

/** A dispatched look run: the task's source is what the store judges identity by. */
function seedLookRun(over: { source?: string } = {}): { runId: string; taskId: string } {
  return withLedger((store) => {
    store.upsertProject({ id: 'p1', worktreeId: 'w1', kind: 'git', permissionLevel: 'standard' })
    store.createTask({
      id: 't1',
      projectId: 'p1',
      goal: 'the daily read-only look',
      acceptance: '{}',
      source: over.source ?? 'look-around'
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
    return { runId: 'r1', taskId: 't1' }
  })
}

function flagsOf(over: Record<string, string | boolean> = {}): Map<string, string | boolean> {
  return new Map(
    Object.entries({
      title: 'flake in build',
      why: 'the build failed twice',
      ask: 'fix it',
      ...over
    })
  )
}

async function runSuggest(
  flags: Map<string, string | boolean>,
  over: { json?: boolean } = {}
): Promise<number | undefined> {
  process.exitCode = undefined
  const ctx: HandlerContext = {
    flags,
    // The mocked class: the suggest command never calls the runtime, the type just must line up.
    client: new RuntimeClient(userDataPath),
    cwd: userDataPath,
    json: over.json ?? false,
    rawArgs: []
  }
  await STEWARD_HANDLERS['steward suggest'](ctx)
  return process.exitCode
}

beforeEach(() => {
  userDataPath = temporaryDirectory('steward-suggest-data-')
  process.env[USER_DATA_ENV] = userDataPath
  delete process.env[STEWARD_RUN_ENV]
  delete process.env[STEWARD_TASK_ENV]
  stdout = []
  stderr = []
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    stdout.push(String(line))
  })
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    stderr.push(String(line))
  })
  process.exitCode = undefined
})

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = previousExitCode
  for (const [name, previous] of [
    [USER_DATA_ENV, previousUserDataPath],
    [STEWARD_RUN_ENV, previousRun],
    [STEWARD_TASK_ENV, previousTask]
  ] as const) {
    if (previous === undefined) {
      delete process.env[name]
    } else {
      process.env[name] = previous
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('orca steward suggest', () => {
  it('writes one open suggestion and prints its id', async () => {
    const { runId, taskId } = seedLookRun()
    process.env[STEWARD_RUN_ENV] = runId
    process.env[STEWARD_TASK_ENV] = taskId

    const code = await runSuggest(flagsOf({ link: 'https://github.com/acme/app/issues/7' }))

    expect(code).toBeUndefined()
    expect(stdout.join('\n')).toMatch(/suggestion \d+/)
    expect(withLedger((store) => store.listSuggestions('p1'))).toMatchObject([
      { runId: 'r1', title: 'flake in build', status: 'open' }
    ])
  })

  it('falls back to the run row when the task environment is absent', async () => {
    const { runId } = seedLookRun()
    process.env[STEWARD_RUN_ENV] = runId

    expect(await runSuggest(flagsOf())).toBeUndefined()
    expect(withLedger((store) => store.listSuggestions('p1'))).toHaveLength(1)
  })

  // Final review F2: the run row is the identity. An environment naming another project's look task
  // must not move the suggestion there — the worker can set any env, and identity comes from the
  // ledger, not from the process.
  it("keeps the run row's own task when the environment names another project's look task", async () => {
    const { runId } = seedLookRun()
    withLedger((store) => {
      store.upsertProject({ id: 'p2', worktreeId: 'w2', kind: 'git', permissionLevel: 'standard' })
      store.createTask({
        id: 't2',
        projectId: 'p2',
        goal: 'the other project’s look',
        acceptance: '{}',
        source: 'look-around'
      })
    })
    process.env[STEWARD_RUN_ENV] = runId
    process.env[STEWARD_TASK_ENV] = 't2'

    expect(await runSuggest(flagsOf())).toBeUndefined()
    expect(withLedger((store) => store.listSuggestions('p2'))).toEqual([])
    expect(withLedger((store) => store.listSuggestions('p1'))).toMatchObject([{ runId: 'r1' }])
  })

  it('refuses a task that is not a look, naming the reason on stderr', async () => {
    const { runId, taskId } = seedLookRun({ source: '' })
    process.env[STEWARD_RUN_ENV] = runId
    process.env[STEWARD_TASK_ENV] = taskId

    expect(await runSuggest(flagsOf())).toBe(2)
    expect(stderr.join('\n')).toContain('not-look')
    expect(withLedger((store) => store.listSuggestions('p1'))).toEqual([])
  })

  it('refuses the fourth suggestion of one run with the store’s reason', async () => {
    const { runId, taskId } = seedLookRun()
    process.env[STEWARD_RUN_ENV] = runId
    process.env[STEWARD_TASK_ENV] = taskId
    for (const title of ['one', 'two', 'three']) {
      expect(await runSuggest(flagsOf({ title }))).toBeUndefined()
    }

    expect(await runSuggest(flagsOf({ title: 'four' }))).toBe(2)
    expect(stderr.join('\n')).toContain('limit')
    expect(withLedger((store) => store.listSuggestions('p1'))).toHaveLength(3)
  })

  it('refuses outside a dispatched run, before touching a ledger', async () => {
    seedLookRun()

    expect(await runSuggest(flagsOf())).toBe(2)
    expect(stderr.join('\n')).toContain('ORCA_STEWARD_RUN')
    expect(withLedger((store) => store.listSuggestions('p1'))).toEqual([])
  })

  it('refuses a missing ledger instead of minting one', async () => {
    const { runId, taskId } = seedLookRun()
    rmSync(ledgerPath())
    process.env[STEWARD_RUN_ENV] = runId
    process.env[STEWARD_TASK_ENV] = taskId

    expect(await runSuggest(flagsOf())).toBe(2)
    expect(stderr.join('\n')).toContain(ledgerPath())
    expect(existsSync(ledgerPath())).toBe(false)
  })

  it('refuses --json: the command has no JSON output', async () => {
    const { runId, taskId } = seedLookRun()
    process.env[STEWARD_RUN_ENV] = runId
    process.env[STEWARD_TASK_ENV] = taskId

    expect(await runSuggest(flagsOf(), { json: true })).toBe(2)
    expect(stderr.join('\n')).toContain('--json')
    expect(withLedger((store) => store.listSuggestions('p1'))).toEqual([])
  })

  it('refuses an incomplete suggestion as invalid, with nothing written', async () => {
    const { runId, taskId } = seedLookRun()
    process.env[STEWARD_RUN_ENV] = runId
    process.env[STEWARD_TASK_ENV] = taskId
    const missing = flagsOf()
    missing.delete('ask')

    expect(await runSuggest(missing)).toBe(2)
    expect(stderr.join('\n')).toContain('invalid')
    expect(withLedger((store) => store.listSuggestions('p1'))).toEqual([])
  })
})
