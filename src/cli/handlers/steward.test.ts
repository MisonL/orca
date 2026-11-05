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

/**
 * Distinctive strings for everything the ledger records verbatim: a launch that injects the prompt
 * through argv puts the whole prompt into `launchCommand`, so the default output must not echo any
 * of these values.
 */
const LAUNCH_MARKER = 'LAUNCHMARK'
const COMMAND_MARKER = 'COMMANDMARK'
const ARGS_MARKER = 'ARGSMARK'
const ENV_MARKER = 'ENVMARK'
const PAYLOAD_MARKER = 'PAYLOADMARK'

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
        launchCommand: `claude --model opus ${LAUNCH_MARKER}`,
        agentCommand: `/opt/bin/claude-${COMMAND_MARKER}`,
        agentArgs: `--model opus ${ARGS_MARKER}`,
        agentEnv: { STEWARD_TEST_ENV: ENV_MARKER },
        cwd: '/repo',
        environmentId: '/repo',
        ptyId: `pty-${id}`,
        worktreeId: 'repo::/repo'
      })
      if (state === 'needs-human') {
        store.finishRun(id, state, Date.now() + 1000)
      }
    }
    store.appendEvent({
      runId: runs[0]?.id ?? 'none',
      kind: 'started',
      payload: seededPayload(),
      at: 5
    })
  } finally {
    store.close()
  }
}

/** Every marker that must stay out of the default output. */
const RECORDED_MARKERS = [LAUNCH_MARKER, COMMAND_MARKER, ARGS_MARKER, ENV_MARKER, PAYLOAD_MARKER]

function seededPayload(): string {
  return JSON.stringify({ prompt: PAYLOAD_MARKER })
}

function payloadBytes(): number {
  return Buffer.byteLength(seededPayload(), 'utf8')
}

function expectNoRecordedMarkers(output: string): void {
  for (const marker of RECORDED_MARKERS) {
    expect(output).not.toContain(marker)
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

  it('keeps the recorded command line and environment out by default', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')

    const printed = printedJson()
    expectNoRecordedMarkers(JSON.stringify(printed))
    expect((printed.runs as Record<string, unknown>[])[0]).not.toHaveProperty('launchCommand')
  })

  it('prints the raw record with --include-payload', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'list', '--include-payload', '--json'], '/tmp/repo')

    const output = JSON.stringify(printedJson())
    for (const marker of [LAUNCH_MARKER, COMMAND_MARKER, ARGS_MARKER, ENV_MARKER]) {
      expect(output).toContain(marker)
    }
    // A listing carries no events, so no payload can appear here whatever the flags say.
    expect(output).not.toContain(PAYLOAD_MARKER)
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
      events: [
        {
          kind: 'started',
          at: 5,
          payloadBytes: payloadBytes()
        }
      ]
    })
  })

  it('keeps the recorded command line, arguments, environment and payload out by default', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'show', 'run-open', '--json'], '/tmp/repo')

    const printed = printedJson()
    expectNoRecordedMarkers(JSON.stringify(printed))
    const [event] = printed.events as Record<string, unknown>[]
    expect(event).not.toHaveProperty('payload')
    expect(printed.run).not.toHaveProperty('launchCommand')
  })

  it('prints the raw record only with --include-payload', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(
      ['steward', 'ledger', 'show', 'run-open', '--include-payload', '--json'],
      '/tmp/repo'
    )

    const printed = printedJson()
    const output = JSON.stringify(printed)
    for (const marker of RECORDED_MARKERS) {
      expect(output).toContain(marker)
    }
    expect(printed.run).toMatchObject({ launchCommand: expect.stringContaining(LAUNCH_MARKER) })
    expect((printed.events as Record<string, unknown>[])[0]).toMatchObject({
      payload: JSON.stringify({ prompt: PAYLOAD_MARKER })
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

  it('prints the run and its events for a human without echoing the recorded text', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'show', 'run-open'], '/tmp/repo')

    const output = String(vi.mocked(console.log).mock.calls[0]?.[0])
    expect(output).toContain('run-open  running')
    expect(output).toContain(`started  (${payloadBytes()} bytes)`)
    expectNoRecordedMarkers(output)
  })

  it('prints the launch detail and payload for a human with --include-payload', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'show', 'run-open', '--include-payload'], '/tmp/repo')

    const output = String(vi.mocked(console.log).mock.calls[0]?.[0])
    for (const marker of RECORDED_MARKERS) {
      expect(output).toContain(marker)
    }
    expect(output).toContain(`launch claude --model opus ${LAUNCH_MARKER}`)
  })

  it('prints the same launch detail for a human listing with --include-payload', async () => {
    seedLedger([{ id: 'run-open' }])

    await main(['steward', 'ledger', 'list', '--include-payload'], '/tmp/repo')

    const output = String(vi.mocked(console.log).mock.calls[0]?.[0])
    // The spec promises the recorded command line, arguments and environment; the listing must not
    // print less than the spec says just because it is the human-readable shape.
    for (const marker of [LAUNCH_MARKER, COMMAND_MARKER, ARGS_MARKER, ENV_MARKER]) {
      expect(output).toContain(marker)
    }
  })
})
