import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
import SyncDatabase from '../../main/sqlite/sync-database'
import { snapshotDigestOf } from '../../shared/steward-m3-digest'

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

/**
 * The pending-count fixture (R17): one unanswered and one answered `needs-human` run, one running
 * run, one unanswered and one answered `launch-failed` event, and one note. Recomputing
 * `countPending` from a single `--json` output must yield 2.
 */
const LAUNCH_FAILED_PAYLOAD = JSON.stringify({
  reason: 'agent_session_exited_during_start',
  cause: { kind: 'exited', exitCode: 1 }
})
const NOTE_TEXT = 'NOTE-MARKER'

function seedDecisionLedger(): void {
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
      id: 'run-answered',
      taskId: 'task-1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      agentCommand: '/opt/bin/claude',
      agentArgs: '',
      agentEnv: {},
      cwd: '/repo',
      environmentId: '/repo',
      ptyId: 'pty-answered',
      worktreeId: 'repo::/repo'
    })
    store.finishRun('run-answered', 'needs-human', 2_000)
    store.setRunHandled('run-answered', true, 2_100)
    store.startRun({
      id: 'run-pending',
      taskId: 'task-1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      agentCommand: '/opt/bin/claude',
      agentArgs: '',
      agentEnv: {},
      cwd: '/repo',
      environmentId: '/repo',
      ptyId: 'pty-pending',
      worktreeId: 'repo::/repo'
    })
    store.finishRun('run-pending', 'needs-human', 3_000)
    store.startRun({
      id: 'run-running',
      taskId: 'task-1',
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude',
      agentCommand: '/opt/bin/claude',
      agentArgs: '',
      agentEnv: {},
      cwd: '/repo',
      environmentId: '/repo',
      ptyId: 'pty-running',
      worktreeId: 'repo::/repo'
    })
    store.appendProjectEvent('project-1', 'launch-failed', LAUNCH_FAILED_PAYLOAD, 4_000)
    store.appendProjectEvent('project-1', 'launch-failed', LAUNCH_FAILED_PAYLOAD, 5_000)
    store.appendProjectEvent('project-1', 'note', JSON.stringify({ text: NOTE_TEXT }), 6_000)
    const answered = store.listProjectEvents('project-1')[0]
    if (answered === undefined) {
      throw new Error('seeded project event missing')
    }
    store.setProjectEventHandled(answered.id, true, 6_100)
  } finally {
    store.close()
  }
}

/** The `countPending` rule the renderer uses, applied to what the CLI printed. */
function pendingFromJson(printed: Record<string, unknown>): {
  total: number
  runs: number
  projectEvents: number
} {
  const runs = (printed.runs as { state: string; handled: boolean }[]).filter(
    (run) => run.state === 'needs-human' && !run.handled
  )
  const projectEvents = (printed.projectEvents as { kind: string; handled: boolean }[]).filter(
    (event) => event.kind === 'launch-failed' && !event.handled
  )
  return {
    total: runs.length + projectEvents.length,
    runs: runs.length,
    projectEvents: projectEvents.length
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

    expect(printedJson()).toEqual({ runs: [], projectEvents: [], costUnavailable: null })
    expect(process.exitCode).toBeUndefined()
    expect(existsSync(ledgerPath())).toBe(false)
    expect(readdirSync(userDataPath)).toEqual([])
  })

  it('carries the last unpriced ending, so “why is this day all estimates” needs no sqlite', async () => {
    seedLedger([{ id: 'run-open' }])
    const store = openLedger(ledgerPath())
    try {
      store.noteCostUnavailable(
        { reason: 'usage_not_enabled', runId: 'run-open' },
        1_790_000_000_000
      )
    } finally {
      store.close()
    }

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')
    expect(printedJson().costUnavailable).toEqual({
      reason: 'usage_not_enabled',
      runId: 'run-open',
      at: 1_790_000_000_000
    })

    await main(['steward', 'ledger', 'list'], '/tmp/repo')
    const text = String(vi.mocked(console.log).mock.calls[1]?.[0])
    expect(text).toContain('unpriced: usage_not_enabled (run run-open, 2026-')
  })

  it('says nothing about pricing when no run has ended unpriced', async () => {
    seedLedger([{ id: 'run-open' }])
    await main(['steward', 'ledger', 'list'], '/tmp/repo')
    // Mutation: print the marker line unconditionally → a ledger that never failed to price would
    // carry a blank "unpriced:" row.
    expect(String(vi.mocked(console.log).mock.calls[0]?.[0])).not.toContain('unpriced:')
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

  it('reports the handled marker, so the view’s pending count can be recomputed from --json (R17)', async () => {
    seedDecisionLedger()

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')

    const printed = printedJson()
    const runs = printed.runs as Record<string, unknown>[]
    const runHandled = new Map(runs.map((run) => [String(run.id), run.handled]))
    expect(runHandled).toEqual(
      new Map([
        ['run-answered', true],
        ['run-pending', false],
        ['run-running', false]
      ])
    )
    const projectEvents = printed.projectEvents as Record<string, unknown>[]
    expect(projectEvents.map((event) => event.kind)).toEqual([
      'launch-failed',
      'launch-failed',
      'note'
    ])
    expect(projectEvents.map((event) => event.handled)).toEqual([true, false, false])
    // The same predicate as `countPending`: needs-human && !handled, launch-failed && !handled.
    expect(pendingFromJson(printed)).toEqual({ total: 2, runs: 1, projectEvents: 1 })
  })

  it('keeps an old unhandled launch failure in the JSON beyond the 20 most recent events', async () => {
    const store = openLedger(ledgerPath())
    let answeredId = 0
    try {
      store.upsertProject({
        id: 'project-1',
        worktreeId: 'repo::/repo',
        kind: 'git',
        permissionLevel: 'standard'
      })
      // The oldest record is a launch that failed before it became a run — a decision still waiting.
      store.appendProjectEvent('project-1', 'launch-failed', LAUNCH_FAILED_PAYLOAD, 10)
      // Two older records that are not pending decisions: an answered failure and a note.
      store.appendProjectEvent('project-1', 'launch-failed', LAUNCH_FAILED_PAYLOAD, 20)
      store.appendProjectEvent('project-1', 'note', JSON.stringify({ text: NOTE_TEXT }), 30)
      const answered = store.listProjectEvents('project-1')[1]
      if (answered === undefined) {
        throw new Error('seeded project event missing')
      }
      answeredId = answered.id
      store.setProjectEventHandled(answered.id, true, 35)
      // Enough later activity to push all three out of the 20-event window.
      for (let index = 0; index < 24; index += 1) {
        store.appendProjectEvent(
          'project-1',
          'note',
          JSON.stringify({ text: `filler-${String(index)}` }),
          100 + index
        )
      }
    } finally {
      store.close()
    }

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')

    const printed = printedJson()
    const projectEvents = printed.projectEvents as {
      id: number
      kind: string
      handled: boolean
    }[]
    // The window still holds its 20 most recent events…
    expect(projectEvents).toHaveLength(21)
    // …plus the pending failure the window dropped, and nothing else from outside it.
    expect(projectEvents[0]).toMatchObject({ kind: 'launch-failed', handled: false })
    expect(projectEvents.filter((event) => event.kind === 'launch-failed')).toHaveLength(1)
    expect(projectEvents.some((event) => event.id === answeredId)).toBe(false)
    expect(projectEvents.some((event) => event.id === 3)).toBe(false)
    // §5: the view's pending count is recomputable from one listing.
    expect(pendingFromJson(printed)).toEqual({ total: 1, runs: 0, projectEvents: 1 })
  })

  it('keeps a project event’s payload out until --include-payload, like every other recorded text', async () => {
    seedDecisionLedger()

    await main(['steward', 'ledger', 'list', '--json'], '/tmp/repo')
    const withoutPayload = printedJson()
    expectNoRecordedMarkers(JSON.stringify(withoutPayload))
    const projectEvent = (withoutPayload.projectEvents as Record<string, unknown>[])[0]
    expect(projectEvent).toMatchObject({
      projectId: 'project-1',
      kind: 'launch-failed',
      payloadBytes: Buffer.byteLength(LAUNCH_FAILED_PAYLOAD, 'utf8')
    })
    expect(projectEvent).not.toHaveProperty('payload')

    await main(['steward', 'ledger', 'list', '--include-payload', '--json'], '/tmp/repo')
    const withPayload = printedJson(1)
    expect((withPayload.projectEvents as Record<string, unknown>[])[2]).toMatchObject({
      kind: 'note',
      payload: JSON.stringify({ text: NOTE_TEXT })
    })
  })

  it('prints project events and the answered marker in the human listing, payload still opt-in', async () => {
    seedDecisionLedger()

    await main(['steward', 'ledger', 'list'], '/tmp/repo')
    const output = String(vi.mocked(console.log).mock.calls[0]?.[0])
    expect(output).toContain('launch-failed')
    expect(output).toContain('project project-1')
    expect(output).toContain('handled')
    // A note is a person's own text; the human listing names it only with the opt-in.
    expect(output).not.toContain(NOTE_TEXT)

    await main(['steward', 'ledger', 'list', '--include-payload'], '/tmp/repo')
    expect(String(vi.mocked(console.log).mock.calls[1]?.[0])).toContain(NOTE_TEXT)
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
      // R17: `show` carries the same handled marker `list` does, because it is the same run view.
      run: {
        id: 'run-open',
        state: 'running',
        projectId: 'project-1',
        taskId: 'task-1',
        handled: false
      },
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

/**
 * A router decision records the prompt, the goal and the acceptance criteria verbatim, so the CLI's
 * default output must not echo any of them (design §5: masking happens at the output layer only, the
 * ledger keeps the original text). `DECISION_SECRET` stands in for that text everywhere below.
 */
const DECISION_SECRET = 'AKIA-SECRET-1234'

/** The one acceptance criterion, a second copy of the secret, so masking has to reach into a list. */
const DECISION_CRITERION = `the key is gone and ${DECISION_SECRET} never reappears`

/** The immutable snapshot the router stored; `--verify` recomputes its sha256 from this exact string. */
const DECISION_SNAPSHOT = JSON.stringify({
  message: `rotate the deploy key ${DECISION_SECRET}`,
  now: 1_760_000_000_000,
  projectId: 'project-1'
})

/**
 * One project with two tasks and one settled `dispatch-task` decision per task. The first decision's
 * goal, message, reason and acceptance criterion all carry `DECISION_SECRET`.
 */
function seedSettledDecisions(): void {
  const store = openLedger(ledgerPath())
  try {
    store.upsertProject({
      id: 'project-1',
      worktreeId: 'repo::/repo',
      kind: 'git',
      permissionLevel: 'standard'
    })
    for (const [taskId, triggerId, goal] of [
      ['task-1', 'message:m1', `rotate the deploy key ${DECISION_SECRET}`],
      ['task-2', 'message:m2', 'write the migration note']
    ] as const) {
      store.createTask({ id: taskId, projectId: 'project-1', goal, acceptance: 'tests' })
      const { id } = store.claimTrigger({
        projectId: 'project-1',
        taskId,
        runId: 'run-1',
        triggerId,
        inputJson: JSON.stringify({
          message: `please ${goal}`,
          runIds: ['run-1'],
          taskIds: [taskId]
        })
      })
      store.settleDecision(id, {
        rule: 'dispatch-task',
        verdictKind: 'dispatch',
        reason: `goal says ${goal}`,
        producedJson: JSON.stringify({
          dispatch: {
            runId: 'run-1',
            taskId,
            goal,
            readonly: false,
            agent: 'claude',
            worktreeId: 'repo::/repo',
            permission: { requested: 'standard', effective: 'default', enforced: false },
            acceptance: { criteria: [DECISION_CRITERION], readonly: false }
          }
        }),
        snapshotJson: DECISION_SNAPSHOT,
        snapshotDigest: snapshotDigestOf(DECISION_SNAPSHOT),
        ruleVersion: 1
      })
    }
  } finally {
    store.close()
  }
}

/** Run one `orca steward ledger decisions` invocation and hand back what it printed. */
async function runDecisionsCli(flags: string[] = []): Promise<string> {
  await main(['steward', 'ledger', 'decisions', ...flags], '/tmp/repo')
  return String(vi.mocked(console.log).mock.calls.at(-1)?.[0])
}

/** One printed decision, as the tests read it back: the fields a replay works from. */
type PrintedDecision = {
  id: number
  projectId: string
  taskId: string
  triggerId: string
  stage: string
  rule: string
  ruleVersion: number
  verdict: { kind: string; reason: string }
  /** Whether a person's veto sent this judgement to escalation; a fact, so `--json` carries it. */
  vetoed: boolean
  /** Whether the judgement handed something to a person (`produced.escalation` present). */
  escalated: boolean
  input: { message: string; runIds: string[]; taskIds: string[] }
  produced: {
    dispatch: {
      goal: string
      agent?: string
      worktreeId?: string
      permission?: { requested: string; effective: string; enforced: boolean }
      acceptance: { criteria: string[]; readonly: boolean }
    }
  }
  snapshotDigest: string
}

/** One `--verify` report, including the exit code the process really took. */
type PrintedVerify = {
  id: number
  digest: string
  reason: string | null
  snapshot: string
  snapshotMasked: boolean
  exitCode: number
}

describe('orca steward ledger decisions', () => {
  it('lists decisions and masks the goal by default', async () => {
    seedSettledDecisions()

    const out = JSON.parse(await runDecisionsCli(['--json'])) as PrintedDecision[]

    // The brief's assertion, verbatim: the goal is masked, and the secret is nowhere in the output.
    expect(out[0]?.produced.dispatch.goal).toContain('已隐藏')
    expect(JSON.stringify(out)).not.toContain(DECISION_SECRET)
    // The same masking reaches every recorded text the design names: message, reason, criteria.
    expect(out[0]?.input.message).toContain('已隐藏')
    expect(out[1]?.verdict.reason).toContain('已隐藏')
    expect(out[1]?.produced.dispatch.acceptance.criteria).toEqual([
      expect.stringContaining('已隐藏')
    ])
    // The facts a person needs to read a dispatch (agent, worktree, permission in force) stay
    // verbatim: masking them would hide §8-6's 「实际生效的权限」 from the only listing that shows it.
    expect(out[1]?.produced.dispatch.agent).toBe('claude')
    expect(out[1]?.produced.dispatch.worktreeId).toBe('repo::/repo')
    expect(out[1]?.produced.dispatch.permission).toEqual({
      requested: 'standard',
      effective: 'default',
      enforced: false
    })
    // The brief's §8-6 shape, spelled out: the effective mode survives the default listing.
    expect(out[1]?.produced.dispatch.permission?.effective).toBe('default')
    // Ids and the digest are what a replay works from, so they are never masked.
    expect(out[1]).toMatchObject({
      id: 2,
      projectId: 'project-1',
      taskId: 'task-2',
      triggerId: 'message:m2',
      stage: 'applied',
      rule: 'dispatch-task',
      verdict: { kind: 'dispatch' },
      input: { runIds: ['run-1'], taskIds: ['task-2'] },
      snapshotDigest: snapshotDigestOf(DECISION_SNAPSHOT),
      ruleVersion: 1
    })
    // The veto is a fact computed before masking, so `--json` carries it beside the masked reason.
    expect(Object.hasOwn(out[0] ?? {}, 'vetoed')).toBe(true)
    expect(out[0]?.vetoed).toBe(false)
    expect(out[0]?.escalated).toBe(false)
    // The snapshot copy is a `--verify` artefact: the listing carries its digest, not the text.
    expect(out[1]).not.toHaveProperty('snapshotJson')
    // Masking is an output concern only: the ledger still holds what the router recorded.
    const store = openLedger(ledgerPath())
    try {
      expect(JSON.stringify(store.getDecision(1))).toContain(DECISION_SECRET)
    } finally {
      store.close()
    }
  })

  it('prints the original text with --include-sensitive', async () => {
    seedSettledDecisions()

    const printed = await runDecisionsCli(['--json', '--include-sensitive'])

    expect(printed).toContain(DECISION_SECRET)
    const out = JSON.parse(printed) as PrintedDecision[]
    expect(out[0]?.produced.dispatch.goal).toBe(`rotate the deploy key ${DECISION_SECRET}`)
    expect(out[0]?.input.message).toBe(`please rotate the deploy key ${DECISION_SECRET}`)
    expect(out[1]?.produced.dispatch.acceptance.criteria).toEqual([DECISION_CRITERION])
    expect(printed).not.toContain('已隐藏')
  })

  it('--verify matches the stored digest and prints the snapshot', async () => {
    seedSettledDecisions()

    const out = JSON.parse(await runDecisionsCli(['--verify', '1', '--json'])) as PrintedVerify

    expect(out.digest).toBe('matched')
    expect(out.reason).toBeNull()
    expect(out.snapshot).toBeTruthy()
    // The complete snapshot verbatim: recomputation needs the bytes the router digested.
    expect(out.snapshot).toBe(DECISION_SNAPSHOT)
    // §5: an unmasked snapshot says so in the same object, next to the snapshot itself.
    expect(out.snapshotMasked).toBe(false)
  })

  it('--verify reports exitCode 0 on a match, so the field never falls back', async () => {
    seedSettledDecisions()

    const out = JSON.parse(await runDecisionsCli(['--verify', '1', '--json'])) as PrintedVerify

    expect(out.exitCode).toBe(0)
    expect(process.exitCode).toBeUndefined()
  })

  it('--verify reports mismatched when the snapshot was altered', async () => {
    seedSettledDecisions()
    // A second connection, because the CLI reads a snapshot copy of the file: this is history edited
    // out from under the recorded digest, which is exactly what `--verify` exists to catch.
    const db = new SyncDatabase(ledgerPath())
    try {
      db.prepare(
        "UPDATE steward_decisions SET snapshotJson = snapshotJson || ' ' WHERE id = 1"
      ).run()
    } finally {
      db.close()
    }

    const printed = await runDecisionsCli(['--verify', '1', '--json'])
    const out = JSON.parse(printed) as PrintedVerify

    expect(out.digest).toBe('mismatched')
    // The mismatch names its cause, so "the snapshot was edited" is distinguishable from a ledger
    // holding no usable digest at all.
    expect(out.reason).toBe('content-changed')
    expect(out.snapshotMasked).toBe(false)
    // The CLI hands back the real exit code inside the same JSON object: a caller piping stdout
    // must not have to guess, and a missing field is a failure rather than a `?? 1` fallback.
    expect(out.exitCode).toBe(1)
    expect(process.exitCode).toBe(1)
  })

  it('does not write to the ledger', async () => {
    seedSettledDecisions()
    const file = ledgerPath()
    const before = statSync(file).mtimeMs

    await runDecisionsCli(['--json'])

    expect(statSync(file).mtimeMs).toBe(before)
  })

  it('narrows the listing to one project and one task', async () => {
    seedSettledDecisions()

    const byTask = JSON.parse(await runDecisionsCli(['--task', 'task-2', '--json'])) as {
      taskId: string
    }[]
    expect(byTask.map((decision) => decision.taskId)).toEqual(['task-2'])

    const byProject = JSON.parse(await runDecisionsCli(['--project', 'project-1', '--json'])) as {
      taskId: string
    }[]
    expect(byProject.map((decision) => decision.taskId)).toEqual(['task-1', 'task-2'])

    expect(JSON.parse(await runDecisionsCli(['--project', 'project-9', '--json']))).toEqual([])
  })

  it('summarises a decision for a human without echoing the recorded text', async () => {
    seedSettledDecisions()

    const output = await runDecisionsCli()

    expect(output).toContain('dispatch-task')
    expect(output).toContain('applied')
    expect(output).toContain('task task-1')
    expect(output).toContain('message:m1')
    expect(output).toContain('已隐藏')
    expect(output).toContain(`ledger: ${ledgerPath()}`)
    expect(output).not.toContain(DECISION_SECRET)
  })

  it('prints a matched verdict and the snapshot for a human', async () => {
    seedSettledDecisions()

    const output = await runDecisionsCli(['--verify', '1'])

    // §5: the report says what follows before it prints the prompt, on the first line.
    expect(output.split('\n')[0]).toBe('⚠ 以下为未脱敏快照（用于复算，请勿外传）')
    expect(output).toContain('matched')
    expect(output).toContain(DECISION_SNAPSHOT)
    expect(output).toContain(`ledger: ${ledgerPath()}`)
  })

  it('reports a ledger whose recorded digest is missing or unusable with a reason', async () => {
    seedSettledDecisions()
    const db = new SyncDatabase(ledgerPath())
    try {
      db.prepare("UPDATE steward_decisions SET snapshotDigest = '' WHERE id = 2").run()
      db.prepare("UPDATE steward_decisions SET snapshotDigest = 'not-a-digest' WHERE id = 1").run()
    } finally {
      db.close()
    }

    const missing = JSON.parse(await runDecisionsCli(['--verify', '2', '--json'])) as PrintedVerify
    expect(missing).toMatchObject({ digest: 'mismatched', reason: 'missing-digest', exitCode: 1 })

    const malformed = JSON.parse(
      await runDecisionsCli(['--verify', '1', '--json'])
    ) as PrintedVerify
    expect(malformed).toMatchObject({
      digest: 'mismatched',
      reason: 'malformed-digest',
      exitCode: 1
    })
  })

  it('refuses --project or --task beside --verify instead of ignoring them', async () => {
    seedSettledDecisions()

    for (const flags of [
      ['--verify', '1', '--project', 'project-1'],
      ['--verify', '1', '--task', 'task-1'],
      ['--verify', '1', '--include-sensitive']
    ]) {
      process.exitCode = undefined
      const printed = await runDecisionsCli([...flags, '--json'])

      expect(JSON.parse(printed)).toMatchObject({
        ok: false,
        error: { code: 'invalid_argument', message: expect.stringContaining('--verify') }
      })
      expect(process.exitCode).toBe(1)
    }
  })

  it('refuses a --verify id too large to name a row exactly', async () => {
    seedSettledDecisions()

    const printed = await runDecisionsCli(['--verify', '99999999999999999999', '--json'])

    expect(JSON.parse(printed)).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })
    expect(process.exitCode).toBe(1)
  })

  it('prints an empty decision list for a missing ledger without creating one', async () => {
    expect(JSON.parse(await runDecisionsCli(['--json']))).toEqual([])
    expect(process.exitCode).toBeUndefined()
    expect(existsSync(ledgerPath())).toBe(false)
    expect(readdirSync(userDataPath)).toEqual([])
  })

  it('reports a decision the ledger does not have', async () => {
    seedSettledDecisions()

    const printed = await runDecisionsCli(['--verify', '99', '--json'])

    expect(JSON.parse(printed)).toMatchObject({
      ok: false,
      error: { code: 'steward_decision_not_found', message: expect.stringContaining('99') }
    })
    expect(process.exitCode).toBe(1)
  })

  it('requires a decision id after --verify', async () => {
    seedSettledDecisions()

    const printed = await runDecisionsCli(['--verify', '--json'])

    expect(JSON.parse(printed)).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })
    expect(process.exitCode).toBe(1)
  })

  it('reports an explicit runtime selector instead of silently ignoring it', async () => {
    seedSettledDecisions()

    await main(['steward', 'ledger', 'decisions', '--environment', 'm4air', '--json'], '/tmp/repo')

    expect(printedJson()).toMatchObject({ ok: false, error: { code: 'invalid_argument' } })
    expect(process.exitCode).toBe(1)
  })
})
