// @vitest-environment happy-dom

/**
 * 给项目留一句话 (§7.5): the one place a note can be written.
 *
 * The contract has two halves that are easy to break separately. The renderer sends the text
 * **exactly as typed** — the main process validates `trim()` but stores verbatim, and a renderer that
 * trimmed would silently disagree with the ledger. And a failed write must say what went wrong while
 * keeping the person's words in the field, because retyping a note to learn it was refused is worse
 * than the refusal.
 */

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type {
  StewardDecisionView,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunOutcomeView,
  StewardRunView,
  StewardTaskView,
  StewardWriteResult
} from '../../../../shared/steward-view-types'
import { StewardProjectDetail } from './steward-project-detail'

function makeProject(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::/work/orca',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

function makeRun(overrides: Partial<StewardRunView> = {}): StewardRunView {
  return {
    id: 'run-1',
    state: 'running',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 100,
    startedAt: 50,
    endedAt: null,
    exit: null,
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function makeTask(overrides: Partial<StewardTaskView> = {}): StewardTaskView {
  return {
    id: 'task-1',
    projectId: 'project-1',
    state: 'running',
    createdAt: 1,
    attemptCount: 1,
    summary: 'Ship the migration',
    ...overrides
  }
}

function dispatchDecision(runId: string, effective: string): StewardDecisionView {
  return {
    id: 1,
    at: 100,
    projectId: 'project-1',
    taskId: 'task-1',
    runId,
    triggerId: `message:${runId}`,
    stage: 'applied',
    rule: 'dispatch-task',
    verdict: { kind: 'dispatch', reason: '…' },
    vetoed: false,
    escalated: false,
    input: { message: '…', runIds: [runId], taskIds: ['task-1'] },
    produced: {
      dispatch: {
        runId,
        taskId: 'task-1',
        goal: '…',
        readonly: false,
        agent: 'claude',
        worktreeId: 'repo::/work/orca',
        permission: {
          requested: 'standard',
          effective: effective as 'default' | 'acceptEdits' | 'full-access' | 'unknown',
          enforced: false
        }
      }
    },
    ruleVersion: 1,
    snapshotDigest: 'a'.repeat(64)
  }
}

function createHarness() {
  const addNote = vi.fn(async (): Promise<StewardWriteResult> => ({ ok: true as const }))
  const api = {
    steward: {
      addNote,
      listRuns: vi.fn(async () => ({ runs: [] })),
      listTasks: vi.fn(async () => ({ tasks: [] })),
      setProjectPermission: vi.fn(async () => ({ ok: true as const }))
    }
  }
  return { api, addNote }
}

let harness: ReturnType<typeof createHarness>
let onChanged: Mock<() => void>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  harness = createHarness()
  onChanged = vi.fn<() => void>()
  window.api = harness.api as unknown as Window['api']
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

/** The attempt rows of the Sessions section, found by its heading, not by being the first section. */
function attemptRows(container: HTMLElement): string[] {
  const sessions = [...container.querySelectorAll('section[aria-labelledby]')].find(
    (section) =>
      document.getElementById(section.getAttribute('aria-labelledby') ?? '')?.textContent ===
      'Sessions'
  )
  return [...(sessions?.querySelectorAll('ol[class] > li') ?? [])].map(
    (row) => row.textContent ?? ''
  )
}

function renderDetail({
  runs = [],
  tasks = [],
  outcomes = new Map<string, StewardRunOutcomeView>(),
  decisions = []
}: {
  runs?: StewardRunView[]
  tasks?: StewardTaskView[]
  outcomes?: ReadonlyMap<string, StewardRunOutcomeView>
  decisions?: StewardDecisionView[]
} = {}) {
  return render(
    <StewardProjectDetail
      project={makeProject()}
      displayName="orca"
      runs={runs}
      events={[] as StewardProjectEventView[]}
      tasks={tasks}
      outcomes={outcomes}
      decisions={decisions}
      schedules={[]}
      schedulesFailed={false}
      tasksFailed={false}
      outcomesFailed={false}
      onChanged={onChanged}
    />
  )
}

function noteField(container: HTMLElement): HTMLInputElement {
  const field = container.querySelector('form input[type="text"]')
  if (!(field instanceof HTMLInputElement)) {
    throw new Error('no note field rendered')
  }
  return field
}

function submitButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector('form button[type="submit"]')
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error('no note submit button rendered')
  }
  return button
}

async function write(container: HTMLElement, text: string): Promise<void> {
  const field = noteField(container)
  fireEvent.change(field, { target: { value: text } })
  fireEvent.submit(field.closest('form') as HTMLFormElement)
  await act(async () => {})
}

describe('StewardProjectDetail note', () => {
  it('records the note exactly as typed, clears the field and refreshes the ledger', async () => {
    const { container } = renderDetail()

    await write(container, '  remember the migration  ')

    expect(harness.addNote).toHaveBeenCalledWith({
      projectId: 'project-1',
      text: '  remember the migration  '
    })
    await waitFor(() => {
      expect(noteField(container).value).toBe('')
    })
    expect(onChanged).toHaveBeenCalled()
  })

  it('submits on Enter through the form, not through a click handler', () => {
    const { container } = renderDetail()

    // Enter in a text field submits its form; the field and the button must live in one.
    expect(noteField(container).closest('form')).not.toBeNull()
    expect(submitButton(container).getAttribute('type')).toBe('submit')
  })

  it('never sends a blank note, and disables the button that would', async () => {
    const { container } = renderDetail()

    await write(container, '   \n\t ')

    expect(harness.addNote).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
    expect(submitButton(container).disabled).toBe(true)
  })

  it('keeps the words and names the reason when the project is gone', async () => {
    harness.addNote.mockResolvedValue({ error: { code: 'steward_project_not_found' } })
    const { container } = renderDetail()

    await write(container, 'ship it on friday')

    expect(container.textContent).toContain(
      'The ledger no longer knows this project, so the note was not recorded.'
    )
    // Nothing was written, so nothing may be cleared.
    expect(noteField(container).value).toBe('ship it on friday')
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('names a closed ledger differently from a missing project', async () => {
    harness.addNote.mockResolvedValue({ error: { code: 'steward_ledger_unavailable' } })
    const { container } = renderDetail()

    await write(container, 'hello')

    expect(container.textContent).toContain(
      'The ledger is not open on this machine, so the note was not recorded.'
    )
  })

  it('falls back to one generic sentence when the IPC call itself rejects', async () => {
    harness.addNote.mockRejectedValue(new Error('ipc unavailable'))
    const { container } = renderDetail()

    await write(container, 'hello')

    expect(container.textContent).toContain('The note could not be recorded.')
    expect(noteField(container).value).toBe('hello')
    expect(onChanged).not.toHaveBeenCalled()
  })
})

/**
 * Task 11B (§6.3): the sessions section split into the ledger by task and the sessions nobody
 * dispatched. The two blocks never mix, and "Done" only ever comes from an accepted outcome
 * (§6.5, R11B-6).
 */
describe('StewardProjectDetail by task', () => {
  it('shows the task chain and the undispatched sessions as two separate blocks', () => {
    const { container } = renderDetail({
      runs: [
        makeRun({ id: 'run-1', startedAt: 100, updatedAt: 300 }),
        makeRun({
          id: 'run-2',
          startedAt: 200,
          updatedAt: 400,
          attemptOf: 'run-1',
          state: 'finished'
        }),
        makeRun({ id: 'manual-1', taskId: 'task-manual', updatedAt: 500 })
      ],
      tasks: [makeTask({ attemptCount: 2 })]
    })

    const text = container.textContent ?? ''
    expect(text).toContain('By task')
    expect(text).toContain('Undispatched sessions')
    expect(text).toContain('Ship the migration')

    const blocks = [...container.querySelectorAll('section > div')]
    const byTask = blocks.find((block) =>
      block.firstElementChild?.textContent?.startsWith('By task')
    )
    const undispatched = blocks.find((block) =>
      block.firstElementChild?.textContent?.startsWith('Undispatched sessions')
    )
    // The manual session is in its own block; it never appears beside a real task's attempts.
    expect(byTask?.textContent).toContain('Attempt 1')
    expect(byTask?.textContent).toContain('Attempt 2')
    expect(byTask?.textContent).not.toContain('task-manual')
    expect(undispatched?.textContent).not.toContain('Ship the migration')
    expect(undispatched?.querySelectorAll('li')).toHaveLength(1)
  })

  it('says Done only for an accepted run, and the process exited otherwise', () => {
    const { container } = renderDetail({
      runs: [
        makeRun({ id: 'accepted', startedAt: 100, updatedAt: 900, state: 'finished' }),
        makeRun({ id: 'exited', startedAt: 200, updatedAt: 800, state: 'finished' })
      ],
      tasks: [makeTask({ attemptCount: 2 })],
      outcomes: new Map<string, StewardRunOutcomeView>([
        ['accepted', { runId: 'accepted', outcome: 'accepted', decidedBy: 'human', at: 1 }],
        ['exited', { runId: 'exited', outcome: 'evidence-passed', decidedBy: 'auto', at: 2 }]
      ])
    })

    const rows = attemptRows(container)
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.includes('Done'))).toEqual([true, false])
    expect(rows[0]).not.toContain('Process exited')
    expect(rows[1]).toContain('Process exited')
    expect(container.textContent).toContain('Evidence passed, awaiting you')
  })

  it('shows the permission each run actually ran with, beside the project’s own level', () => {
    const { container } = renderDetail({
      runs: [makeRun({ id: 'run-1' })],
      tasks: [makeTask()],
      decisions: [dispatchDecision('run-1', 'default')]
    })

    expect(attemptRows(container)[0]).toContain('This run ran with: Default · asked for Standard')
    expect(container.textContent).toContain('Project permission')
  })

  it('says the run permission was not recorded instead of leaving the line out', () => {
    const { container } = renderDetail({ runs: [makeRun()], tasks: [makeTask()] })

    expect(attemptRows(container)[0]).toContain('This run ran with: Not recorded')
  })

  it('says the task information could not be read without hiding the sessions', () => {
    const { container } = render(
      <StewardProjectDetail
        project={makeProject()}
        displayName="orca"
        runs={[makeRun({ id: 'run-1', state: 'failed', endedAt: 200 })]}
        events={[]}
        tasks={[]}
        outcomes={new Map()}
        decisions={[]}
        schedules={[]}
        schedulesFailed={false}
        tasksFailed={true}
        outcomesFailed={false}
        onChanged={onChanged}
      />
    )

    expect(container.textContent).toContain('Task information could not be read')
    // The sessions are still listed; a failed task read never blanks the ledger.
    expect(container.textContent).toContain('Undispatched sessions')
  })
})
