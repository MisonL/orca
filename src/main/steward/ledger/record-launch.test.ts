import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isRecordableAgentLaunch,
  launchRecordFor,
  recordAgentLaunch,
  recordLaunchFailure,
  recordSpawnedAgentLaunch
} from './record-launch'
import { setStewardChangeNotifier } from './change-notifier'
import { getLedger, setLedger } from './ledger-singleton'
import { openLedger, type LedgerStore } from './store'

function temporaryStore(): LedgerStore {
  const dir = mkdtempSync(join(tmpdir(), 'steward-ledger-launch-'))
  return openLedger(join(dir, 'ledger.db'))
}

const launch = (overrides: Partial<Parameters<typeof recordAgentLaunch>[1]> = {}) => ({
  worktreeId: 'r::/tmp/a',
  cwd: '/tmp/a',
  launchCommand: 'claude --dangerously-skip-permissions',
  agentArgs: '--dangerously-skip-permissions',
  agentEnv: { ANTHROPIC_MODEL: 'opus' },
  environmentId: '/tmp/a',
  taskId: null,
  agent: 'claude' as const,
  ...overrides
})

describe('recordAgentLaunch', () => {
  it('creates a manual task when no task id is given, and reuses it on the second launch', () => {
    const s = temporaryStore()
    const first = recordAgentLaunch(s, launch())
    const second = recordAgentLaunch(s, launch())
    expect(second.taskId).toBe(first.taskId)
    expect(s.listOpenRuns()).toHaveLength(2)
    s.close()
  })

  it('records a run with no provider session yet and the recovery recipe that took effect', () => {
    const s = temporaryStore()
    const run = recordAgentLaunch(s, launch())
    expect(run).toMatchObject({
      agent: 'claude',
      providerSessionId: null,
      launchCommand: 'claude --dangerously-skip-permissions',
      agentArgs: '--dangerously-skip-permissions',
      agentEnv: { ANTHROPIC_MODEL: 'opus' },
      cwd: '/tmp/a',
      environmentId: '/tmp/a',
      state: 'running'
    })
    // A fresh launch has no identity to dedupe on, so it must be listed for recovery.
    expect(s.listOpenRuns().map((open) => open.id)).toEqual([run.id])
    s.close()
  })

  it('records the workspace the launch happened in, for recovery to put it back', () => {
    const s = temporaryStore()
    const run = recordAgentLaunch(s, launch({ worktreeId: 'repo::/tmp/a' }))
    expect(run.worktreeId).toBe('repo::/tmp/a')
    expect(s.listOpenRuns()[0].worktreeId).toBe('repo::/tmp/a')
    s.close()
  })

  it('records the daemon session that holds the run, so boot can judge whether it is alive', () => {
    const s = temporaryStore()
    const run = recordAgentLaunch(s, launch({ ptyId: 'pty-9' }))
    expect(run.ptyId).toBe('pty-9')
    expect(s.listOpenRuns()[0].ptyId).toBe('pty-9')
    s.close()
  })

  it('leaves the pty id empty when the launch did not name one', () => {
    const s = temporaryStore()
    expect(recordAgentLaunch(s, launch()).ptyId).toBe('')
    s.close()
  })

  it('uses an explicit task id without creating a manual task', () => {
    const s = temporaryStore()
    const first = recordAgentLaunch(s, launch({ taskId: 'task-dispatched' }))
    const second = recordAgentLaunch(s, launch({ taskId: 'task-dispatched' }))
    expect(first.taskId).toBe('task-dispatched')
    expect(second.id).not.toBe(first.id)
    s.close()
  })

  it('gives each worktree its own manual task', () => {
    const s = temporaryStore()
    const a = recordAgentLaunch(s, launch())
    const b = recordAgentLaunch(
      s,
      launch({ worktreeId: 'r::/tmp/b', cwd: '/tmp/b', environmentId: '/tmp/b' })
    )
    expect(b.taskId).not.toBe(a.taskId)
    s.close()
  })
})

describe('isRecordableAgentLaunch', () => {
  const fresh = {
    agent: 'claude',
    isReattach: false,
    spawnIntent: 'interactive',
    resumeOrigin: undefined,
    resumeProviderSession: undefined
  }

  it('records a fresh claude launch', () => {
    expect(isRecordableAgentLaunch(fresh)).toBe(true)
  })

  it('leaves restores, resumes, reattaches, shells and other agents out', () => {
    expect(isRecordableAgentLaunch({ ...fresh, isReattach: true })).toBe(false)
    expect(isRecordableAgentLaunch({ ...fresh, spawnIntent: 'automatic-restore' })).toBe(false)
    expect(isRecordableAgentLaunch({ ...fresh, spawnIntent: 'user-resume' })).toBe(false)
    expect(isRecordableAgentLaunch({ ...fresh, resumeOrigin: 'saved' })).toBe(false)
    expect(isRecordableAgentLaunch({ ...fresh, resumeProviderSession: { id: 's' } })).toBe(false)
    expect(isRecordableAgentLaunch({ ...fresh, agent: undefined })).toBe(false)
    expect(isRecordableAgentLaunch({ ...fresh, agent: 'codex' })).toBe(false)
  })
})

describe('recordSpawnedAgentLaunch', () => {
  const facts = {
    worktreeId: 'r::/tmp/a',
    cwd: '/tmp/a',
    launchCommand: 'claude',
    agentCommand: 'claude',
    environmentId: '/tmp/a',
    agentArgs: '',
    agentEnv: {},
    ptyId: 'pty-1'
  }

  it('does nothing while the ledger is not booted, and warns only once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setLedger(null)
    expect(getLedger()).toBeNull()
    recordSpawnedAgentLaunch(facts)
    recordSpawnedAgentLaunch(facts)
    const stewardWarnings = warn.mock.calls.filter((call) => String(call[0]).includes('steward'))
    expect(stewardWarnings).toHaveLength(1)
    warn.mockRestore()
  })

  it('never throws when the ledger write fails, so the PTY launch still succeeds', () => {
    const s = temporaryStore()
    const failing: LedgerStore = {
      close: () => s.close(),
      getSchemaVersion: () => s.getSchemaVersion(),
      listOpenRuns: () => s.listOpenRuns(),
      listRuns: (options) => s.listRuns(options),
      getRun: (id) => s.getRun(id),
      listEvents: (runId, limit) => s.listEvents(runId, limit),
      listProjects: () => s.listProjects(),
      listProjectEvents: (projectId, limit) => s.listProjectEvents(projectId, limit),
      getProjectEvent: (eventId) => s.getProjectEvent(eventId),
      appendProjectEvent: (projectId, kind, payload, at) =>
        s.appendProjectEvent(projectId, kind, payload, at),
      setProjectPermission: (projectId, level, now) =>
        s.setProjectPermission(projectId, level, now),
      addProjectNote: (projectId, text, now) => s.addProjectNote(projectId, text, now),
      upsertProject: (input) => s.upsertProject(input),
      getProject: (id) => s.getProject(id),
      createTask: (input) => s.createTask(input),
      findTaskByGoal: (projectId, goal) => s.findTaskByGoal(projectId, goal),
      startRun: () => {
        throw new Error('disk full')
      },
      bindProviderSession: (runId, sessionId) => s.bindProviderSession(runId, sessionId),
      setRunState: (id, state, attemptId) => s.setRunState(id, state, attemptId),
      claimRun: (id, attemptId) => s.claimRun(id, attemptId),
      reattachRun: (id, ptyId, attemptId, facts) => s.reattachRun(id, ptyId, attemptId, facts),
      finishRun: (id, state, endedAt, event) => s.finishRun(id, state, endedAt, event),
      appendEvent: (input) => s.appendEvent(input),
      setRunHandled: (runId, handled, now) => s.setRunHandled(runId, handled, now),
      setProjectEventHandled: (eventId, handled, now) =>
        s.setProjectEventHandled(eventId, handled, now)
    }
    setLedger(failing)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => recordSpawnedAgentLaunch(facts)).not.toThrow()

    // The worst case, said out loud rather than degraded to a warning: the PTY is live, nothing in
    // the ledger names it, so it will never be listed, recovered or ended. Silence here is what
    // makes a run disappear without a trace.
    expect(error).toHaveBeenCalledTimes(1)
    const [message] = error.mock.calls[0]
    expect(String(message)).toContain('launched but could not be recorded')
    expect(String(message)).toContain('/tmp/a')
    expect(String(message)).toContain('will not appear in the ledger or be recovered')
    // And it really is missing: nothing was recorded to make up for it.
    expect(s.listRuns()).toHaveLength(0)

    error.mockRestore()
    setLedger(null)
    s.close()
  })

  it('records the launch in the injected ledger', () => {
    const s = temporaryStore()
    setLedger(s)
    recordSpawnedAgentLaunch(facts)
    expect(s.listOpenRuns()).toHaveLength(1)
    setLedger(null)
    s.close()
  })

  it('records the PTY the spawn commit started', () => {
    const s = temporaryStore()
    setLedger(s)
    recordSpawnedAgentLaunch(facts)
    expect(s.listOpenRuns()[0].ptyId).toBe('pty-1')
    setLedger(null)
    s.close()
  })

  it('tells the UI a run changed once the launch is in the ledger', () => {
    const s = temporaryStore()
    setLedger(s)
    const changed = vi.fn()
    setStewardChangeNotifier(changed)

    recordSpawnedAgentLaunch(facts)

    expect(changed).toHaveBeenCalledWith('run', undefined)
    setStewardChangeNotifier(null)
    setLedger(null)
    s.close()
  })
})

describe('launchRecordFor', () => {
  const config = { agentArgs: '--model opus', agentEnv: { ANTHROPIC_MODEL: 'opus' } }
  const fresh = {
    worktreeId: 'r::/tmp/a',
    launchConfig: config,
    agent: 'claude',
    isReattach: false,
    spawnIntent: 'interactive',
    resumeOrigin: undefined,
    resumeProviderSession: undefined,
    launchCommand: 'claude --model opus'
  }

  it('returns the recipe that took effect for a fresh claude launch', () => {
    expect(launchRecordFor(fresh)).toEqual({
      worktreeId: 'r::/tmp/a',
      agentCommand: '',
      agentArgs: '--model opus',
      agentEnv: { ANTHROPIC_MODEL: 'opus' }
    })
  })

  it('records the commanded verbatim, leaving an absent one empty for recovery to fall back on', () => {
    const launchConfig = { agentArgs: '--model opus', agentEnv: {} }
    expect(
      launchRecordFor({
        ...fresh,
        launchConfig: { ...launchConfig, agentCommand: '/opt/claude/bin/claude' }
      })
    ).toMatchObject({ agentCommand: '/opt/claude/bin/claude' })
    // Not substituted with a default here: the ledger must not claim a command the launch never had.
    expect(
      launchRecordFor({ ...fresh, launchConfig: { ...launchConfig, agentCommand: '' } })
    ).toMatchObject({ agentCommand: '' })
    expect(launchRecordFor({ ...fresh, launchConfig })).toMatchObject({ agentCommand: '' })
  })

  it.each([
    ['a restore', { spawnIntent: 'automatic-restore' }],
    ['a resume built from saved facts', { spawnIntent: 'user-resume' }],
    ['a resume with an origin', { resumeOrigin: 'saved' }],
    ['a resume with a provider session', { resumeProviderSession: { id: 's-1' } }],
    ['a reattach', { isReattach: true }],
    ['another agent', { agent: 'codex' }],
    ['a shell with no launch agent', { agent: undefined }],
    ['a spawn with no worktree', { worktreeId: undefined }],
    ['a spawn with no recipe', { launchConfig: undefined }],
    ['a spawn with no launch command', { launchCommand: undefined }]
  ])('returns null for %s', (_label, overrides) => {
    expect(launchRecordFor({ ...fresh, ...overrides })).toBeNull()
  })
})

describe('recordAgentLaunch and project permission', () => {
  const projectOf = (s: LedgerStore) => s.getProject('project:r::/tmp/a')

  it('seeds the level the launch actually ran at: a bypass flag is full access', () => {
    const s = temporaryStore()
    recordAgentLaunch(s, launch())
    expect(projectOf(s)?.permissionLevel).toBe('full')
    s.close()
  })

  it('seeds standard for a launch that carried no bypass flag', () => {
    const s = temporaryStore()
    recordAgentLaunch(s, launch({ agentArgs: '--model opus', agentCommand: 'claude --model opus' }))
    expect(projectOf(s)?.permissionLevel).toBe('standard')
    s.close()
  })

  it('reads the flag from the recorded command when no separate arguments were recorded', () => {
    const s = temporaryStore()
    // Pre-v3 rows: the whole command line, with its flags, and no `agentArgs`.
    recordAgentLaunch(
      s,
      launch({ agentArgs: '', agentCommand: "claude '--dangerously-skip-permissions'" })
    )
    expect(projectOf(s)?.permissionLevel).toBe('full')
    s.close()
  })

  it('does not read a flag out of a prompt that only mentions it', () => {
    const s = temporaryStore()
    recordAgentLaunch(
      s,
      launch({ agentArgs: '', agentCommand: 'claude --append-system-prompt "never use x"' })
    )
    expect(projectOf(s)?.permissionLevel).toBe('standard')
    s.close()
  })

  it('leaves a project level the user chose alone when a launch upserts the project', () => {
    const s = temporaryStore()
    s.upsertProject({
      id: 'project:r::/tmp/a',
      worktreeId: 'r::/tmp/a',
      kind: 'git',
      permissionLevel: 'restricted'
    })
    // The launch carries its own derived level (full here); it must not reset what the user chose.
    recordAgentLaunch(s, launch())
    expect(projectOf(s)?.permissionLevel).toBe('restricted')
    s.close()
  })
})

describe('recordLaunchFailure', () => {
  const record = {
    worktreeId: 'r::/tmp/a',
    agentCommand: 'claude',
    agentArgs: '--dangerously-skip-permissions',
    agentEnv: { ANTHROPIC_MODEL: 'opus' }
  }
  const detail = {
    reason: 'agent_session_exited_during_start' as const,
    cause: { kind: 'exited' as const, exitCode: 1 }
  }

  afterEach(() => {
    setLedger(null)
    setStewardChangeNotifier(null)
  })

  it('records one launch-failed event carrying only the reason and the exit cause', () => {
    const s = temporaryStore()
    setLedger(s)

    recordLaunchFailure(record, detail)

    const events = s.listProjectEvents('project:r::/tmp/a')
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('launch-failed')
    const payload = JSON.parse(events[0].payload)
    expect(payload).toEqual({
      reason: 'agent_session_exited_during_start',
      cause: { kind: 'exited', exitCode: 1 }
    })
    // Only the reason and the cause: this payload is shown without the sensitive-field opt-in.
    expect(Object.keys(payload).sort()).toEqual(['cause', 'reason'])
    expect(events[0].payload).not.toContain('opus')
    expect(events[0].payload).not.toContain('dangerously')
    s.close()
  })

  it('records the project the failed launch belonged to at the level its recipe ran at', () => {
    const s = temporaryStore()
    setLedger(s)

    recordLaunchFailure(record, detail)

    expect(s.getProject('project:r::/tmp/a')).toMatchObject({
      worktreeId: 'r::/tmp/a',
      kind: 'git',
      permissionLevel: 'full'
    })
    s.close()
  })

  it('leaves a project level the user chose alone', () => {
    const s = temporaryStore()
    s.upsertProject({
      id: 'project:r::/tmp/a',
      worktreeId: 'r::/tmp/a',
      kind: 'git',
      permissionLevel: 'restricted'
    })
    setLedger(s)

    recordLaunchFailure(record, detail)

    expect(s.getProject('project:r::/tmp/a')?.permissionLevel).toBe('restricted')
    s.close()
  })

  it('does nothing while the ledger is not booted', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setLedger(null)
    expect(() => recordLaunchFailure(record, detail)).not.toThrow()
    warn.mockRestore()
  })

  it('never throws when the write fails, so a rejected launch cannot fail twice', () => {
    const s = temporaryStore()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    setLedger(
      new Proxy(s, {
        get: (target, key) =>
          key === 'appendProjectEvent'
            ? () => {
                throw new Error('disk full')
              }
            : Reflect.get(target, key, target)
      })
    )

    expect(() => recordLaunchFailure(record, detail)).not.toThrow()
    expect(error).toHaveBeenCalledTimes(1)
    s.close()
  })

  it('tells the UI the project changed, so the failure is visible without polling', () => {
    const s = temporaryStore()
    setLedger(s)
    const changed = vi.fn()
    setStewardChangeNotifier(changed)

    recordLaunchFailure(record, detail)

    expect(changed).toHaveBeenCalledWith('project', 'project:r::/tmp/a')
    s.close()
  })
})
