/**
 * The push discipline (§6.5, §12.1 notification rules): a system notification is for a decision and
 * nothing else, it says at most 100 words, and it is composed from the same facts the pane shows.
 *
 * The cases here are the spec's negative cases as much as its positive ones — a session that merely
 * changed state must stay in the badge, not in the notification center.
 */
import { describe, expect, it, vi } from 'vitest'
import type {
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'

// The real catalog interpolates these; the harness must too, or the assertions would pass on a body
// full of placeholders.
vi.mock('@/i18n/i18n', () => ({
  translate: (_key: string, fallback: string, values?: Record<string, string | number>): string =>
    fallback.replace(/\{\{\s*(\w+)\s*\}\}/g, (placeholder, name: string) =>
      values && name in values ? String(values[name]) : placeholder
    )
}))

import { buildStewardDecisionNotification, collectStewardDecisions } from './steward-notify'

function run(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'needs-human',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 500,
    startedAt: 100,
    endedAt: 400,
    exit: { code: 3, cause: { kind: 'exited', exitCode: 3 } },
    handled: false,
    ...overrides
  }
}

function project(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::/work/orca',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

function launchFailure(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 7,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 600,
    payloadBytes: 2,
    payload: JSON.stringify({
      reason: 'agent_session_exited_during_start',
      cause: { kind: 'exited', exitCode: 1 }
    }),
    handled: false,
    ...overrides
  }
}

describe('collectStewardDecisions', () => {
  it('returns nothing for runs that merely changed state', () => {
    const decisions = collectStewardDecisions(
      [project()],
      [
        run({ state: 'running', endedAt: null, exit: null }),
        run({ id: 'run-2', state: 'finished' }),
        run({ id: 'run-3', state: 'failed' }),
        run({ id: 'run-4', state: 'needs-human', handled: true })
      ]
    )

    expect(decisions).toEqual([])
  })

  it('names a run that stopped for a person and a launch that failed, newest first', () => {
    const decisions = collectStewardDecisions([project()], [run({ updatedAt: 500 })], {
      'project-1': [launchFailure({ at: 600 }), launchFailure({ id: 6, at: 10, handled: true })]
    })

    expect(decisions.map((decision) => [decision.kind, decision.key, decision.at])).toEqual([
      ['launch-failed', 'steward-decision:event:7', 600],
      ['needs-human', 'steward-decision:run:run-1', 500]
    ])
    expect(decisions[0]?.projectName).toBe('orca')
    expect(decisions[1]?.context).toBe('Exited with code 3')
  })
})

describe('buildStewardDecisionNotification', () => {
  it('says which thing needs a person, one line of context and where to answer', () => {
    const decisions = collectStewardDecisions([project()], [run()])
    expect(buildStewardDecisionNotification(decisions)).toEqual({
      title: 'A decision needs you',
      body: 'A session in orca stopped for a person (Exited with code 3). Open Steward → Needs your call to answer.'
    })
  })

  it('stays under 100 words with many decisions, a long name and a long reason', () => {
    const longName = 'a'.repeat(80)
    const decisions = collectStewardDecisions(
      [project(), project({ id: 'project-2', worktreeId: `repo::/work/${longName}` })],
      [run(), run({ id: 'run-2' })],
      {
        'project-2': Array.from({ length: 5 }, (_, index) =>
          launchFailure({
            id: 20 + index,
            projectId: 'project-2',
            at: 700 + index,
            payload: JSON.stringify({
              cause: { kind: 'unknown', reason: 'cause_unreported' },
              detail: 'x '.repeat(400)
            })
          })
        )
      }
    )

    const notification = buildStewardDecisionNotification(decisions)
    expect(notification).not.toBeNull()
    expect(notification!.body.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(100)
    expect(notification!.title.split(/\s+/)).toHaveLength(4)
    expect(notification!.body).toContain('7 decisions are waiting')
  })

  it('has nothing to say when nothing needs a person', () => {
    expect(buildStewardDecisionNotification([])).toBeNull()
  })
})
