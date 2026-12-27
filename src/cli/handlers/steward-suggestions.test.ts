import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
import type { SuggestionLine } from './steward-suggestions'
import { STEWARD_HANDLERS } from './steward'

/**
 * `orca steward ledger suggestions` (M5 §4.12, Q-M5-8 ①): the supported queue read a look uses
 * instead of opening `steward-ledger.db` with sqlite itself. It names one project's open keys and the
 * dismissed keys that still close theirs, reads a snapshot copy, and writes nothing.
 */

const USER_DATA_ENV = 'ORCA_USER_DATA_PATH'
const DAY_MS = 24 * 60 * 60 * 1000
const previousUserDataPath = process.env[USER_DATA_ENV]
const previousRun = process.env[STEWARD_RUN_ENV]
const previousExitCode = process.exitCode
const directories: string[] = []
let userDataPath = ''
let ledgerPath = ''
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

/** One suggestion, with its id back so the seed can dismiss exactly the row it means. */
function seedOne(
  store: LedgerStore,
  taskId: string,
  runId: string,
  title: string,
  at: number
): number {
  const written = store.suggestForRun({
    taskId,
    runId,
    title,
    why: 'the look found something a person could act on',
    ask: 'take a look when there is a minute',
    link: null,
    now: at
  })
  if (!written.written) {
    throw new Error(`the seed wrote no suggestion for ${title}`)
  }
  return written.id
}

/**
 * Two open suggestions, one dismissed inside the 30-day window and one dismissed outside it, plus a
 * second project a contradicting `--project` can be pointed at.
 */
function seedQueue(): void {
  const clock = Date.now()
  withLedger((store) => {
    store.upsertProject({ id: 'p1', worktreeId: 'w1', kind: 'git', permissionLevel: 'standard' })
    store.upsertProject({ id: 'p2', worktreeId: 'w2', kind: 'git', permissionLevel: 'standard' })
    store.createTask({
      id: 't1',
      projectId: 'p1',
      goal: 'the daily read-only look',
      acceptance: '{}',
      source: 'look-around'
    })
    store.createTask({
      id: 't2',
      projectId: 'p1',
      goal: 'the earlier look that got dismissed',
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
    store.startRun({
      id: 'r2',
      taskId: 't2',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      cwd: '/w',
      environmentId: '/w'
    })
    seedOne(store, 't1', 'r1', 'stale docs', clock - 2000)
    seedOne(store, 't1', 'r1', 'untracked scratch dir', clock - 1000)
    const justDismissed = seedOne(store, 't1', 'r1', 'flake in build', clock - 3000)
    const longDismissed = seedOne(store, 't2', 'r2', 'old news', clock - 41 * DAY_MS)
    // Dismissed moments ago: the key still closes a suggestion, so it belongs in the answer.
    store.dismissSuggestion('p1', justDismissed, clock - 500, 'already tracked elsewhere')
    // Dismissed past the window: the key is free again, so listing it would tell a look a lie.
    store.dismissSuggestion('p1', longDismissed, clock - 40 * DAY_MS, 'declined last month')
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

function digestOfLedger(): string {
  return createHash('sha256').update(readFileSync(ledgerPath)).digest('hex')
}

beforeEach(() => {
  userDataPath = mkdtempSync(join(tmpdir(), 'steward-suggestions-data-'))
  directories.push(userDataPath)
  ledgerPath = join(userDataPath, LEDGER_FILE_NAME)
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
  it('names the run’s project and lists its open keys and the dismissal that still closes one', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    expect(await run()).toBeUndefined()
    const text = stdout.join('\n')
    expect(text).toContain('p1: 2 open, 1 dismissed')
    expect(text).toContain('stale docs')
    expect(text).toContain('untracked scratch dir')
    expect(text).toContain('flake in build')
    // Mutation: list every dismissal the store returns → "old news" reappears and this is red.
    expect(text).not.toContain('old news')
  })

  it('takes --project when the environment names no run', async () => {
    expect(await run({ project: 'p1' })).toBeUndefined()
    expect(stdout.join('\n')).toContain('p1: 2 open, 1 dismissed')
  })

  it('prints when a dismissed key closed, which is what the window is judged on', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    await run()
    const dismissedLine = stdout.find((line) => line.startsWith('dismissed'))
    if (dismissedLine === undefined) {
      throw new Error('no dismissed row was printed')
    }
    expect(dismissedLine).toContain('closed 20')
  })

  it('prints the same rows as JSON on request', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    await run({}, { json: true })
    const parsed: {
      projectId: string
      open: SuggestionLine[]
      dismissed: SuggestionLine[]
    } = JSON.parse(stdout.join(''))
    expect(parsed.projectId).toBe('p1')
    expect(parsed.open).toHaveLength(2)
    expect(parsed.dismissed).toHaveLength(1)
    expect(parsed.dismissed[0].status).toBe('dismissed')
    expect(parsed.dismissed[0].resolvedAt).toBeGreaterThan(Date.now() - DAY_MS)
  })

  it('reads a copy: the queue, the event rows and the ledger file itself do not move', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    const before = withLedger((store) => ({
      open: store.listSuggestions('p1').length,
      events: store.listProjectEvents('p1').length
    }))
    const digest = digestOfLedger()
    await run()
    const after = withLedger((store) => ({
      open: store.listSuggestions('p1').length,
      events: store.listProjectEvents('p1').length
    }))
    expect(after).toEqual(before)
    expect(digestOfLedger()).toBe(digest)
  })

  it('refuses, and reads nothing, when neither --project nor a run names a project', async () => {
    expect(await run()).toBe(2)
    expect(stdout).toHaveLength(0)
    expect(stderr.join('\n')).toContain('--project')
  })

  it('refuses an empty --project instead of falling back to another project', async () => {
    process.env[STEWARD_RUN_ENV] = 'r1'
    expect(await run({ project: '   ' })).toBe(2)
    expect(stderr.join('\n')).toContain('needs a value')
    expect(stdout).toHaveLength(0)
  })

  it('refuses a run the ledger does not hold', async () => {
    process.env[STEWARD_RUN_ENV] = 'ghost-run'
    expect(await run()).toBe(2)
    expect(stderr.join('\n')).toContain('is not in the ledger')
  })

  it('refuses a --project that contradicts the run’s own project rather than retargeting', async () => {
    // The hazard this closes: a look naming some other project id would read that queue, exit 0.
    process.env[STEWARD_RUN_ENV] = 'r1'
    expect(await run({ project: 'p2' })).toBe(2)
    expect(stderr.join('\n')).toContain('is not the project of run')
    expect(stdout).toHaveLength(0)
  })

  it('refuses a --project the ledger does not hold, instead of an empty queue that reads as no history', async () => {
    expect(await run({ project: 'p-ghost' })).toBe(2)
    expect(stderr.join('\n')).toContain('is not in the ledger')
  })

  it('rejects a remote selector like its sibling ledger reads do', async () => {
    // `--environment` is a global flag, so nothing above the handler would notice it being ignored.
    await expect(run({ environment: 'other-host' })).rejects.toThrow(/does not retarget/)
  })

  it('lists nothing for a named project when there is no ledger yet', async () => {
    rmSync(ledgerPath, { force: true })
    expect(existsSync(ledgerPath)).toBe(false)
    expect(await run({ project: 'p9' })).toBeUndefined()
    expect(stdout.join('\n')).toContain('p9: 0 open, 0 dismissed')
  })

  it('has not loosened the write command: a bare `steward suggest` call still exits 2 and writes 0', async () => {
    // A-M5-16 ③ — the read joins the surface; `steward suggest`'s own refusal口径 stays put. An
    // unknown flag is stopped one layer above (the CLI reports it as exit 1 before dispatch).
    process.env[STEWARD_RUN_ENV] = 'r1'
    process.exitCode = undefined
    const before = withLedger((store) => store.listSuggestions('p1').length)
    const ctx: HandlerContext = {
      flags: new Map([['title', 'flake in build']]),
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
