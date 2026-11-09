// @vitest-environment happy-dom

/**
 * 接班会's screen contract (§7.4 / §9): it has no empty state. When `buildBriefing` has nothing to
 * say the pane renders nothing at all — no heading, no "all clear", no card. The two headings carry
 * the time anchor's honesty: a first visit talks about the ledger, a return talks about the gap.
 */

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardProjectEventView, StewardRunView } from '../../../../shared/steward-view-types'

vi.mock('@/i18n/i18n', () => ({
  translate: (_key: string, fallback: string, values?: Record<string, string | number>): string =>
    fallback.replace(/\{\{\s*(\w+)\s*\}\}/g, (placeholder, name: string) =>
      values && name in values ? String(values[name]) : placeholder
    )
}))

import { StewardBriefingPane } from './steward-briefing-pane'

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'finished',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 20,
    startedAt: 10,
    endedAt: 20,
    exit: null,
    handled: false,
    ...overrides
  }
}

function makeEvent(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 30,
    payloadBytes: 2,
    payload: '{}',
    handled: false,
    ...overrides
  }
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  cleanup()
})

describe('StewardBriefingPane', () => {
  it('renders nothing at all when there is nothing to narrate', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[makeRun({ startedAt: 10, endedAt: 20 })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={1_000}
      />
    )

    expect(container.textContent).toBe('')
    expect(container.querySelector('section')).toBeNull()
  })

  it('says it could not read the anchor instead of looking like silence', () => {
    const { container, getByRole, queryByText } = render(
      <StewardBriefingPane
        runs={[makeRun({ state: 'needs-human' })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={null}
        anchorReadFailed
      />
    )

    expect(getByRole('alert').textContent).toBe('The briefing could not be read.')
    // A failure is named, never turned into narrative the ledger did not provide.
    expect(container.querySelector('section')).toBeNull()
    expect(queryByText('Since you last looked')).toBeNull()
    expect(queryByText('The ledger already holds this')).toBeNull()
  })

  it('renders nothing while the visit anchor is still being read', () => {
    const { container } = render(
      <StewardBriefingPane
        runs={[makeRun({ state: 'needs-human' })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={null}
      />
    )

    expect(container.textContent).toBe('')
  })

  it('narrates the gap since the last visit, one line per kind of change', () => {
    const { getByText, queryByText } = render(
      <StewardBriefingPane
        runs={[
          makeRun({ id: 'run-1', state: 'running', startedAt: 1_200, endedAt: null }),
          makeRun({
            id: 'run-2',
            state: 'needs-human',
            startedAt: 10,
            endedAt: 20,
            updatedAt: 1_400
          })
        ]}
        projectEvents={{ 'project-1': [makeEvent({ at: 1_300 })] }}
        pendingRuns={[
          makeRun({
            id: 'run-2',
            state: 'needs-human',
            startedAt: 10,
            endedAt: 20,
            updatedAt: 1_400
          })
        ]}
        pendingProjectEvents={{ 'project-1': [makeEvent({ at: 1_300 })] }}
        lastSeenAt={1_000}
      />
    )

    expect(getByText('Since you last looked')).toBeTruthy()
    expect(getByText('One session started')).toBeTruthy()
    expect(getByText('One launch failed before it started')).toBeTruthy()
    // The launch failure is a decision of its own, so the run and the event both count.
    expect(getByText('2 decisions appeared that need you')).toBeTruthy()
    expect(getByText('2 decisions are waiting for you in all')).toBeTruthy()
    expect(queryByText('1 session ended')).toBeNull()
  })

  it('speaks about the ledger, not about a gap, on a first visit', () => {
    const { getByText, queryByText } = render(
      <StewardBriefingPane
        runs={[makeRun({ id: 'run-1', state: 'finished', startedAt: 10, endedAt: 20 })]}
        projectEvents={{}}
        pendingRuns={[]}
        pendingProjectEvents={{}}
        lastSeenAt={0}
      />
    )

    expect(getByText('The ledger already holds this')).toBeTruthy()
    expect(getByText('One session started')).toBeTruthy()
    expect(getByText('One session ended')).toBeTruthy()
    expect(queryByText('Since you last looked')).toBeNull()
  })

  it('counts a waiting decision once, as waiting, when nothing new arrived', () => {
    const waiting = makeRun({ state: 'needs-human', startedAt: 10, endedAt: 20, updatedAt: 20 })
    const { getByText, queryByText } = render(
      <StewardBriefingPane
        runs={[waiting]}
        projectEvents={{}}
        pendingRuns={[waiting]}
        pendingProjectEvents={{}}
        lastSeenAt={1_000}
      />
    )

    expect(getByText('One earlier decision still waits for you')).toBeTruthy()
    expect(queryByText('One decision appeared that needs you')).toBeNull()
  })

  it('still speaks about a decision the window has moved past (§2.1)', () => {
    const oldDecision = makeRun({
      state: 'needs-human',
      startedAt: 10,
      endedAt: 20,
      updatedAt: 20
    })
    const { container, getByText } = render(
      <StewardBriefingPane
        runs={[]}
        projectEvents={{}}
        pendingRuns={[oldDecision]}
        pendingProjectEvents={{}}
        lastSeenAt={1_000}
      />
    )

    // Nothing happened since the anchor, but something old still waits: silence would be a lie.
    expect(container.querySelector('section')).not.toBeNull()
    expect(getByText('One earlier decision still waits for you')).toBeTruthy()
  })
})
