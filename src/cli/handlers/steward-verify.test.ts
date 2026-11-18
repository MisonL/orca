import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The verify command answers from the ledger file and never contacts a runtime; keep the client out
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
import SyncDatabase from '../../main/sqlite/sync-database'
import { LEDGER_FILE_NAME, openLedger, type LedgerStore } from '../../main/steward/ledger/store'
import { raiseTransitionMarker } from '../../main/steward/ledger/ledger-transition'
import { STEWARD_HANDLERS } from './steward'

/**
 * `orca steward verify -- <cmd…>` is the one CLI subcommand that writes the ledger (design §2.3): the
 * acceptance command runs as a real child, and its real exit code is what the run is judged on.
 * Exercised through the steward handler table (the path `main` dispatches to), against a real ledger
 * file and a real cwd.
 */

const USER_DATA_ENV = 'ORCA_USER_DATA_PATH'
const RUN_ENV = 'ORCA_STEWARD_RUN'
const previousUserDataPath = process.env[USER_DATA_ENV]
const previousRun = process.env[RUN_ENV]
const previousExitCode = process.exitCode
const temporaryDirectories: string[] = []
let userDataPath = ''
let repo = ''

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

/**
 * One dispatched run, recorded the way a dispatch records it: `beginAttemptRun` leaves it
 * `launching` with the `steward-begin:<runId>` recipe, which is the "recorded, not started yet"
 * state verify refuses to attribute commands to.
 */
function beginRun(cwd: string): string {
  return withLedger((store) => {
    store.upsertProject({ id: 'p1', worktreeId: 'w1', kind: 'git', permissionLevel: 'standard' })
    return store.beginAttemptRun({
      decisionId: 1,
      taskId: 't1',
      projectId: 'p1',
      goal: 'g',
      acceptance: { criteria: ['tests pass'], readonly: false },
      cwd
    }).runId
  })
}

/** The state a live worker's run is in: the launch took the recipe and the pty back over. */
function startRun(runId: string): void {
  withLedger((store) => {
    store.takeoverLaunch(runId, {
      ptyId: 'pty-1',
      worktreeId: 'w1',
      agentCommand: 'claude',
      agentArgs: '--permission-mode acceptEdits',
      agentEnv: {},
      launchCommand: 'claude'
    })
  })
}

function commandEvents(runId: string): { payload: string }[] {
  return withLedger((store) => store.listEvents(runId).filter((event) => event.kind === 'command'))
}

/**
 * Run verify the way the CLI dispatches it: through the steward handler table, from `cwd`, with the
 * raw arguments the entry point would hand over (`main` dispatches this subcommand before the parser,
 * see `runStewardVerify`). The run id comes from `ORCA_STEWARD_RUN`, as in a dispatched terminal.
 */
async function runVerify(
  args: string[],
  cwd = repo,
  envRunId: string | null = currentRun
): Promise<number | undefined> {
  if (envRunId === null) {
    delete process.env[RUN_ENV]
  } else {
    process.env[RUN_ENV] = envRunId
  }
  return await inDirectory(cwd, () => invokeVerify(new Map(), args))
}

/** The `--run <id>` form: the flag the parser reads from before the separator. */
async function runVerifyWithFlag(runId: string, command: string[]): Promise<number | undefined> {
  return await inDirectory(repo, () => invokeVerify(new Map([['run', runId]]), command))
}

/** The directory the handler sees is `process.cwd()`; the runner restores it afterwards. */
/** Turn the test ledger into the v8 shape a stranded verify sees: no v9 cost table, stamp 8. */
function downgradeLedgerToV8(): void {
  const db = new SyncDatabase(ledgerPath())
  try {
    db.exec('DROP TABLE IF EXISTS steward_run_costs')
    db.exec('PRAGMA user_version = 8')
  } finally {
    db.close()
  }
}

async function inDirectory(cwd: string, run: () => Promise<number | undefined>) {
  const previous = process.cwd()
  process.chdir(cwd)
  try {
    return await run()
  } finally {
    process.chdir(previous)
  }
}

async function invokeVerify(
  flags: Map<string, string | boolean>,
  command: string[]
): Promise<number | undefined> {
  process.exitCode = undefined
  // Handlers receive the arguments after the command path, as `runStewardVerify` passes them.
  const rawArgs: string[] = ['--']
  if (flags.size > 0) {
    rawArgs.unshift('--run', String(flags.get('run')))
  }
  rawArgs.push(...command)
  await STEWARD_HANDLERS['steward verify']({
    flags,
    rawArgs,
    cwd: process.cwd(),
    json: false
  } as unknown as HandlerContext)
  return process.exitCode
}

let currentRun = ''

beforeEach(() => {
  userDataPath = temporaryDirectory('steward-verify-data-')
  repo = temporaryDirectory('steward-verify-repo-')
  process.env[USER_DATA_ENV] = userDataPath
  delete process.env[RUN_ENV]
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  process.exitCode = undefined
})

afterEach(() => {
  vi.restoreAllMocks()
  // The runner's own exit code goes back as it was: this file changed it on purpose, per test.
  process.exitCode = previousExitCode
  if (previousUserDataPath === undefined) {
    delete process.env[USER_DATA_ENV]
  } else {
    process.env[USER_DATA_ENV] = previousUserDataPath
  }
  if (previousRun === undefined) {
    delete process.env[RUN_ENV]
  } else {
    process.env[RUN_ENV] = previousRun
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('orca steward verify', () => {
  it('records the real exit code', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)

    const code = await runVerify(['node', '-e', 'process.exit(3)'])

    expect(code).toBe(3)
    const events = commandEvents(currentRun)
    expect(events.at(-1)).toMatchObject({ kind: 'command' })
    expect(JSON.parse(events.at(-1)!.payload)).toMatchObject({
      // The recorded line is shell-quoted, so it is what a person would type and what the report quotes.
      command: "node -e 'process.exit(3)'",
      exitCode: 3
    })
  })

  it('records a clean run as exit code 0', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)

    expect(await runVerify(['node', '-e', 'process.exit(0)'])).toBe(0)
    expect(JSON.parse(commandEvents(currentRun).at(-1)!.payload)).toMatchObject({ exitCode: 0 })
  })

  it('refuses a run that is not in flight', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    withLedger((store) =>
      store.finishRun(currentRun, 'finished', Date.now(), {
        kind: 'finished',
        payload: '{}',
        at: Date.now()
      })
    )
    const before = withLedger((store) => store.listEvents(currentRun).length)

    expect(await runVerify(['true'])).toBe(2)

    expect(withLedger((store) => store.listEvents(currentRun))).toHaveLength(before)
  })

  it('refuses a run that was recorded but never started', async () => {
    currentRun = beginRun(repo)
    const before = withLedger((store) => store.listEvents(currentRun).length)

    expect(await runVerify(['true'])).toBe(2)

    expect(withLedger((store) => store.listEvents(currentRun))).toHaveLength(before)
  })

  it('writes no evidence while a migration marker is up, and still reports the command exit (Task 5 step 1)', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    raiseTransitionMarker(ledgerPath(), process.pid)
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    // Another process is migrating this ledger: the narrow writer must not touch it. The command still
    // ran, so the exit code is the command's own and the missing evidence is said out loud.
    expect(await runVerify(['node', '-e', 'process.exit(0)'])).toBe(0)
    expect(write.mock.calls.map((call) => String(call[0]))).toContain('evidence: missing\n')
    expect(commandEvents(currentRun)).toHaveLength(0)
  })

  it('refuses evidence written from another directory', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    const otherDir = temporaryDirectory('steward-verify-other-')

    expect(await runVerify(['true'], otherDir)).toBe(2)

    expect(commandEvents(currentRun)).toHaveLength(0)
  })

  it('refuses an unknown run id, and writes none', async () => {
    const runId = beginRun(repo)
    startRun(runId)
    expect(await runVerify(['true'], repo, 'no-such-run')).toBe(2)
    expect(commandEvents(runId)).toHaveLength(0)
  })

  it('takes the run id from --run when the environment does not carry one', async () => {
    const runId = beginRun(repo)
    startRun(runId)
    expect(await runVerifyWithFlag(runId, ['node', '-e', 'process.exit(4)'])).toBe(4)
    expect(JSON.parse(commandEvents(runId).at(-1)!.payload)).toMatchObject({ exitCode: 4 })
  })

  it('refuses a --run that disagrees with the dispatched run, and writes nothing to either', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    const sibling = beginRun(repo)
    startRun(sibling)
    const before = withLedger(
      (store) => store.listEvents(currentRun).length + store.listEvents(sibling).length
    )
    const refused = vi.mocked(console.error).mock.calls.length

    // The environment names one run and the flag another: the sibling is in flight and in the same
    // cwd, so only this check stands between the command and the wrong run's evidence.
    process.env[RUN_ENV] = currentRun
    expect(await inDirectory(repo, () => invokeVerify(new Map([['run', sibling]]), ['true']))).toBe(
      2
    )

    const after = withLedger(
      (store) => store.listEvents(currentRun).length + store.listEvents(sibling).length
    )
    expect(after).toBe(before)
    expect(vi.mocked(console.error).mock.calls.length).toBeGreaterThan(refused)
  })

  it('accepts a --run that agrees with the environment', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    process.env[RUN_ENV] = currentRun
    expect(await runVerifyWithFlag(currentRun, ['node', '-e', 'process.exit(5)'])).toBe(5)
    expect(JSON.parse(commandEvents(currentRun).at(-1)!.payload)).toMatchObject({ exitCode: 5 })
  })

  it('refuses outside any dispatched run without creating a ledger', async () => {
    expect(await runVerify(['true'], repo, null)).toBe(2)
    expect(existsSync(ledgerPath())).toBe(false)
  })

  it('refuses an empty command after the separator', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)

    expect(await runVerify([])).toBe(2)
    expect(commandEvents(currentRun)).toHaveLength(0)
  })

  it("says evidence: written beside the command's own non-zero exit code", async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    // Acceptance ①: the command failed on its own, the evidence landed, and the two facts are told
    // apart — the code is the child's, the word is verify's.
    expect(await runVerify(['node', '-e', 'process.exit(3)'])).toBe(3)
    // Mutation: put the evidence state into the exit code → this call returns something else.
    expect(write.mock.calls.map((call) => String(call[0]))).toContain('evidence: written\n')
  })

  it("says evidence: missing without borrowing the command's zero exit code", async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    // A migration raised after the run check and before the write is the window the marker covers;
    // raising it here models the integration case without racing a real migration.
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    raiseTransitionMarker(ledgerPath(), process.pid)

    // Acceptance ②: the command succeeded, the evidence did not land, and the exit code is still the
    // command's own 0 — silence about the missing evidence is the one thing verify never does.
    expect(await runVerify(['node', '-e', 'process.exit(0)'])).toBe(0)
    expect(write.mock.calls.map((call) => String(call[0]))).toContain('evidence: missing\n')
    expect(commandEvents(currentRun)).toHaveLength(0)
  })

  it('says when the evidence landed but this file cannot count the run cost', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const writeError = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    // A v8 file (the plan's upgrade-stranding case): the evidence is legal and lands, but there is
    // no cost table to read it through. Mutation: report only `evidence: written` → a worker reads
    // a recorded command as a counted one.
    downgradeLedgerToV8()

    expect(await runVerify(['node', '-e', 'process.exit(0)'])).toBe(0)
    expect(write.mock.calls.map((call) => String(call[0]))).toContain('evidence: written\n')
    expect(writeError.mock.calls.map((call) => String(call[0]))).toContain(
      'steward verify: the ledger predates run costs; this command cannot be counted against the run\n'
    )
  })

  it('records a child that cannot be started as exit code 1, whichever event comes first', async () => {
    currentRun = beginRun(repo)
    startRun(currentRun)

    const code = await runVerify([join(repo, 'no-such-command-xyz')])

    expect(code).toBe(1)
    expect(JSON.parse(commandEvents(currentRun).at(-1)!.payload)).toMatchObject({
      command: join(repo, 'no-such-command-xyz'),
      exitCode: 1
    })
  })
})
