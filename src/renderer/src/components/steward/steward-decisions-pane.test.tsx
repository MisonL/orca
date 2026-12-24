// @vitest-environment happy-dom

/**
 * The 待你拍板 pane's contract (§7.5, R15): what needs a person, newest first; the evidence behind a
 * card on expand; answering through `steward:setDecisionHandled`; and taking that answer back from
 * the recently-handled list. It also guards the actions that must NOT exist — M2 has no executor for
 * approving, escalating or re-dispatching, and a button with nothing behind it is worse than none.
 */

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  StewardChangedPayload,
  StewardGetRunResult,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView,
  StewardWriteResult
} from '../../../../shared/steward-view-types'
import StewardPage from './StewardPage'
import { formatLedgerTime } from './steward-ledger-model'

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
    state: 'needs-human',
    taskId: 'task-1',
    projectId: 'project-1',
    ptyId: 'pty-1',
    worktreeId: 'repo::/work/orca',
    cwd: '/work/orca',
    updatedAt: 100,
    startedAt: 50,
    endedAt: 400,
    exit: { code: 3, cause: { kind: 'exited', exitCode: 3 } },
    handled: false,
    attemptOf: null,
    ...overrides
  }
}

function makeEvent(overrides: Partial<StewardProjectEventView> = {}): StewardProjectEventView {
  return {
    id: 1,
    projectId: 'project-1',
    kind: 'launch-failed',
    at: 500,
    payloadBytes: 2,
    payload: JSON.stringify({
      reason: 'agent_session_exited_during_start',
      cause: { kind: 'exited', exitCode: 1 }
    }),
    handled: false,
    hasRun: false,
    ...overrides
  }
}

type LedgerState = {
  runs: StewardRunView[]
  events: StewardProjectEventView[]
  projects: StewardProjectView[]
}

function createHarness(initial: Partial<LedgerState> = {}) {
  const state: LedgerState = {
    runs: initial.runs ?? [],
    events: initial.events ?? [],
    projects: initial.projects ?? []
  }
  let changeListener: ((payload: StewardChangedPayload) => void) | null = null
  const api = {
    steward: {
      listProjects: vi.fn(async () => ({ projects: state.projects })),
      listProjectEvents: vi.fn(async () => ({ events: state.events })),
      listRuns: vi.fn(async () => ({ runs: state.runs })),
      listTasks: vi.fn(async () => ({ tasks: [] })),
      listOutcomes: vi.fn(async () => ({ outcomes: [] })),
      listSchedules: vi.fn(async () => ({ schedules: [] })),
      listOutcomeRows: vi.fn(async () => ({ rows: [] })),
      getRun: vi.fn(async (): Promise<StewardGetRunResult> => ({
        run: state.runs[0],
        events: [
          { id: 1, runId: 'run-1', kind: 'started', at: 50, payloadBytes: 18 },
          { id: 2, runId: 'run-1', kind: 'failed', at: 400, payloadBytes: 12 }
        ]
      })),
      setProjectPermission: vi.fn(),
      addNote: vi.fn(),
      setDecisionHandled: vi.fn(async (): Promise<StewardWriteResult> => ({ ok: true as const })),
      listDecisions: vi.fn(async () => ({ decisions: [] })),
      // M5 §4.6/§4.7: the suggestions pane and the look block read on mount.
      listSuggestions: vi.fn(async () => ({ suggestions: [] })),
      listDismissedSuggestions: vi.fn(async () => ({ suggestions: [] })),
      dismissSuggestion: vi.fn(async () => ({ ok: true })),
      startSuggestion: vi.fn(async () => ({ goal: '' })),
      lookStatus: vi.fn(async () => ({ statuses: [] })),
      clearLookAroundPause: vi.fn(async () => ({ ok: true })),
      humanAction: vi.fn(async (): Promise<StewardWriteResult> => ({ ok: true as const })),
      onChanged: vi.fn((callback: (payload: StewardChangedPayload) => void) => {
        changeListener = callback
        return () => {
          changeListener = null
        }
      })
    },
    ui: {
      get: vi.fn().mockResolvedValue({ stewardActiveTab: undefined }),
      set: vi.fn().mockResolvedValue(undefined)
    }
  }
  return {
    api,
    state,
    pushChange(payload: StewardChangedPayload): void {
      act(() => {
        changeListener?.(payload)
      })
    }
  }
}

type Harness = ReturnType<typeof createHarness>

let harness: Harness

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  harness = createHarness()
  window.api = harness.api as unknown as Window['api']
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function renderDecisions() {
  const result = render(<StewardPage />)
  await act(async () => {})
  // §7.1: anything pending opens the page on this tab; nothing pending needs one click.
  const tab = [...document.querySelectorAll('[role="tab"]')].find(
    (candidate) => candidate.textContent === 'Needs your call'
  )
  if (tab?.getAttribute('aria-selected') !== 'true') {
    fireEvent.click(tab as HTMLElement)
    await act(async () => {})
  }
  return result
}

function pendingItems(): HTMLElement[] {
  return [...document.querySelectorAll('ul[aria-label="Waiting for you"] > li')] as HTMLElement[]
}

function handledList(): HTMLElement {
  const list = document.querySelector('ul[aria-label="Recently handled"]')
  if (!list) {
    throw new Error('the recently handled list is not rendered')
  }
  return list as HTMLElement
}

function buttonNamed(scope: ParentNode, name: string): HTMLElement {
  const button = [...scope.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === name
  )
  if (!button) {
    throw new Error(`no button named ${name}`)
  }
  return button as HTMLElement
}

/** The card's own header is its expand toggle; there is no separate expand button to hunt for. */
function toggleOf(item: HTMLElement): HTMLElement {
  const toggle = item.querySelector('button')
  if (!toggle) {
    throw new Error('the decision card has no toggle')
  }
  return toggle as HTMLElement
}

describe('StewardDecisionsPane list', () => {
  it('lists blocked runs and failed launches together, newest first', async () => {
    harness = createHarness({
      projects: [makeProject()],
      runs: [
        makeRun({ id: 'older', cwd: '/work/beta', updatedAt: 100, endedAt: 100 }),
        makeRun({ id: 'newer', cwd: '/work/alpha', updatedAt: 900, endedAt: 900 })
      ],
      events: [makeEvent({ at: 500 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    const cards = pendingItems().map((item) => item.textContent ?? '')
    expect(cards).toHaveLength(3)
    // Newest first: the 900 run, the 500 launch failure, the 100 run.
    expect(cards[0]).toContain('alpha')
    expect(cards[1]).toContain('Launch failed')
    expect(cards[2]).toContain('beta')
  })

  it('leaves out the decisions a person has already answered', async () => {
    harness = createHarness({
      projects: [makeProject()],
      runs: [makeRun({ id: 'answered', handled: true, updatedAt: 800, cwd: '/work/answered' })],
      events: [makeEvent({ id: 7, at: 700 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    const cards = pendingItems().map((item) => item.textContent ?? '')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toContain('Launch failed')
    expect(cards[0]).not.toContain('answered')
  })

  it('shows the decisions empty state when nothing waits on a person', async () => {
    harness = createHarness({ projects: [makeProject()] })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    expect(document.body.textContent).toContain('Nothing needs your call')
    expect(pendingItems()).toHaveLength(0)
  })

  it('keeps a healthy session and a note out of the list', async () => {
    harness = createHarness({
      projects: [makeProject()],
      runs: [makeRun({ id: 'busy', state: 'running', handled: false })],
      events: [makeEvent({ id: 7, kind: 'note' })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    expect(pendingItems()).toHaveLength(0)
  })
})

describe('StewardDecisionsPane evidence', () => {
  it('reveals a blocked session on click, without any prompt payload', async () => {
    harness = createHarness({
      projects: [makeProject()],
      runs: [makeRun({ id: 'run-1', agentCommand: 'command-marker', updatedAt: 900 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    expect(document.body.textContent).not.toContain('Exited with code 3')
    fireEvent.click(toggleOf(pendingItems()[0] as HTMLElement))

    await waitFor(() => {
      const text = document.body.textContent ?? ''
      expect(text).toContain('Exited with code 3')
      expect(text).toContain('Needs a person')
      // The recent-events summary comes from `getRun` without the payload opt-in.
      expect(text).toContain('Session started')
      expect(text).toContain('Session failed')
    })
    expect(harness.api.steward.getRun).toHaveBeenCalledWith({ runId: 'run-1' })
    // D-M2-4: the run row's sensitive fields are never rendered here.
    expect(document.body.textContent).not.toContain('command-marker')
  })

  it('expands on Enter as well, and collapses on a second activate', async () => {
    harness = createHarness({ projects: [makeProject()], runs: [makeRun({ updatedAt: 900 })] })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.keyDown(toggleOf(pendingItems()[0] as HTMLElement), { key: 'Enter' })
    await waitFor(() => {
      expect(document.body.textContent).toContain('Exited with code 3')
    })
    // §7.3: Enter opens the evidence; answering stays an explicit button press.
    expect(harness.api.steward.setDecisionHandled).not.toHaveBeenCalled()

    fireEvent.click(toggleOf(pendingItems()[0] as HTMLElement))
    await waitFor(() => {
      expect(document.body.textContent).not.toContain('Exited with code 3')
    })
    expect(harness.api.steward.setDecisionHandled).not.toHaveBeenCalled()
  })

  it('collapses the expanded evidence on Escape', async () => {
    harness = createHarness({ projects: [makeProject()], runs: [makeRun({ updatedAt: 900 })] })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.keyDown(toggleOf(pendingItems()[0] as HTMLElement), { key: 'Enter' })
    await waitFor(() => {
      expect(document.body.textContent).toContain('Exited with code 3')
    })

    // Mutation: drop the Escape branch → an opened card can only be closed by activating it again.
    fireEvent.keyDown(toggleOf(pendingItems()[0] as HTMLElement), { key: 'Escape' })
    await waitFor(() => {
      expect(document.body.textContent).not.toContain('Exited with code 3')
    })
    // Escape closes the reading pane; it is not an answer and never writes to the ledger.
    expect(harness.api.steward.setDecisionHandled).not.toHaveBeenCalled()
  })

  it('words a failed launch up without argv or environment', async () => {
    harness = createHarness({ projects: [makeProject()], events: [makeEvent({ at: 900 })] })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(toggleOf(pendingItems()[0] as HTMLElement))

    const text = document.body.textContent ?? ''
    expect(text).toContain('The agent session exited during startup')
    expect(text).toContain('Exited with code 1')
    // Readable prose, not the JSON: no key name survives.
    expect(text).not.toContain('agent_session_exited_during_start')
    expect(text).not.toContain('exitCode')
    expect(text).not.toContain('"cause"')
  })
})

describe('StewardDecisionsPane answering', () => {
  it('answers a run through the seventh channel and drops the card once the ledger re-reads', async () => {
    harness = createHarness({ projects: [makeProject()], runs: [makeRun({ id: 'run-1' })] })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()
    const readsBefore = harness.api.steward.listRuns.mock.calls.length

    // The write lands, and the next read is what the pane shows.
    harness.state.runs = [makeRun({ id: 'run-1', handled: true })]
    fireEvent.click(buttonNamed(pendingItems()[0] as HTMLElement, 'Mark as handled'))

    await waitFor(() => {
      expect(harness.api.steward.setDecisionHandled).toHaveBeenCalledWith({
        runId: 'run-1',
        handled: true
      })
    })
    await waitFor(() => {
      expect(pendingItems()).toHaveLength(0)
    })
    expect(harness.api.steward.listRuns.mock.calls.length).toBeGreaterThan(readsBefore)
    expect(document.body.textContent).toContain('Nothing needs your call')
  })

  it('answers a failed launch by its own event id', async () => {
    harness = createHarness({ projects: [makeProject()], events: [makeEvent({ id: 42 })] })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(buttonNamed(pendingItems()[0] as HTMLElement, 'Mark as handled'))

    await waitFor(() => {
      expect(harness.api.steward.setDecisionHandled).toHaveBeenCalledWith({
        projectEventId: 42,
        handled: true
      })
    })
  })

  it('takes an answer back from the recently handled list, and the card comes back', async () => {
    harness = createHarness({
      projects: [makeProject()],
      runs: [makeRun({ id: 'run-1', handled: true, updatedAt: 900 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    expect(pendingItems()).toHaveLength(0)
    fireEvent.click(buttonNamed(document.body, 'Recently handled'))
    expect(handledList().textContent).toContain('orca')

    harness.state.runs = [makeRun({ id: 'run-1', handled: false, updatedAt: 900 })]
    fireEvent.click(buttonNamed(handledList(), 'Undo'))

    await waitFor(() => {
      expect(harness.api.steward.setDecisionHandled).toHaveBeenCalledWith({
        runId: 'run-1',
        handled: false
      })
    })
    await waitFor(() => {
      expect(pendingItems()).toHaveLength(1)
    })
    expect(pendingItems()[0]?.textContent).toContain('orca')
  })

  it('dates a handled decision by when the session ended, not when it was answered', async () => {
    harness = createHarness({
      projects: [makeProject()],
      // Answering refreshes `updatedAt` (5s), so a card dated by it would show the click, not the
      // stop. R22: the decision time is the end of the session.
      runs: [makeRun({ id: 'run-1', handled: true, endedAt: 90, updatedAt: 5_000 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(buttonNamed(document.body, 'Recently handled'))
    const handled = handledList().textContent ?? ''
    expect(handled).toContain(formatLedgerTime(90))
    expect(handled).not.toContain(formatLedgerTime(5_000))
  })

  it('names a run the ledger no longer holds instead of pretending it was saved', async () => {
    harness = createHarness({ projects: [makeProject()], runs: [makeRun({ id: 'run-1' })] })
    harness.api.steward.setDecisionHandled.mockResolvedValue({
      error: { code: 'steward_run_not_found' }
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(buttonNamed(pendingItems()[0] as HTMLElement, 'Mark as handled'))

    await waitFor(() => {
      expect(document.body.textContent).toContain(
        'The ledger no longer holds this decision, so nothing was recorded.'
      )
    })
    // The card stays: nothing was answered, so nothing may disappear.
    expect(pendingItems()).toHaveLength(1)
  })

  it('offers no action beyond answering and taking that answer back (§7.5)', async () => {
    harness = createHarness({
      projects: [makeProject()],
      runs: [makeRun({ id: 'run-1', updatedAt: 900 })],
      events: [makeEvent({ id: 7, at: 800 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    const labels = [...document.body.querySelectorAll('button')].map(
      (button) => button.textContent?.trim() ?? ''
    )
    expect(labels.filter((label) => /^(mark as handled|undo)$/i.test(label))).toEqual([
      'Mark as handled',
      'Mark as handled'
    ])
    // The actions M2 has no executor for: approve, escalate the permission level, re-dispatch.
    expect(
      labels.filter((label) =>
        /approve|accept|escalat|upgrade|grant|full access|retry|dispatch/i.test(label)
      )
    ).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// M3 (design §2.4): the six escalations get the five cards, each with its own real consumer. Every
// answer goes through `steward:humanAction`, never through the M2 marker — except `launch-failed`,
// which keeps M2's card and its `steward:setDecisionHandled`.
// ---------------------------------------------------------------------------------------------

function cardFor(title: string): HTMLElement {
  const item = pendingItems().find((candidate) => candidate.textContent?.includes(title))
  if (!item) {
    throw new Error(`no card titled ${title}`)
  }
  return item
}

function actionButtons(item: HTMLElement): string[] {
  // The card's header is itself a button (the expand toggle); only the action row counts here.
  return [...item.querySelectorAll('[data-steward-card-actions] button')].map(
    (button) => button.textContent?.trim() ?? ''
  )
}

function m3Event(
  kind: StewardProjectEventView['kind'],
  overrides: Partial<StewardProjectEventView> = {}
): StewardProjectEventView {
  return makeEvent({
    kind,
    payload: '{"detail":"the router said so"}',
    ...overrides
  })
}

describe('StewardDecisionsPane M3 cards', () => {
  it('shows the five cards with the §2.4 titles and each card’s own actions', async () => {
    harness = createHarness({
      projects: [makeProject()],
      events: [
        m3Event('decision-pending', { id: 11, at: 600 }),
        m3Event('evidence-passed', { id: 12, at: 500 }),
        m3Event('router-error', { id: 13, at: 400, hasRun: true }),
        m3Event('interrupted', { id: 14, at: 300, hasRun: true }),
        m3Event('budget-stop', { id: 15, at: 200 }),
        m3Event('stalled', { id: 16, at: 100 })
      ]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    expect(pendingItems()).toHaveLength(6)
    expect(actionButtons(cardFor('Needs your call'))).toEqual([
      'Approve this one dispatch',
      'Reject'
    ])
    expect(actionButtons(cardFor('Evidence passed, ready for you'))).toEqual([
      'Accept the output',
      'Redo with feedback'
    ])
    expect(actionButtons(cardFor('This round failed and needs handling'))).toEqual([
      'Mark as handled',
      'Retry once',
      'Give up'
    ])
    expect(actionButtons(cardFor('Process state unknown (it may still be running)'))).toEqual([
      'Mark as handled',
      'Retry once',
      'Stop'
    ])
    expect(actionButtons(cardFor('Today’s budget is used up'))).toEqual(['Mark as handled'])
    expect(actionButtons(cardFor('No progress for 2 hours'))).toEqual([
      'Mark as handled',
      'Ask it to stop'
    ])
  })

  it('answers “reject” through the router, addressed to the card', async () => {
    harness = createHarness({
      projects: [makeProject()],
      events: [m3Event('decision-pending', { id: 7 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(buttonNamed(cardFor('Needs your call'), 'Reject'))

    await waitFor(() => {
      expect(harness.api.steward.humanAction).toHaveBeenCalledWith({
        action: 'reject-dispatch',
        targetId: 'event:7'
      })
    })
    // The M2 marker is never the M3 consumer for an escalation card.
    expect(harness.api.steward.setDecisionHandled).not.toHaveBeenCalled()
  })

  it('offers only acknowledge on an exhausted budget, and says when it resumes', async () => {
    harness = createHarness({
      projects: [makeProject()],
      events: [m3Event('budget-stop', { id: 15 })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    const card = cardFor('Today’s budget is used up')
    expect(actionButtons(card)).toEqual(['Mark as handled'])
    expect(card.textContent).toContain('No new tasks today; dispatch resumes tomorrow at 00:00')
  })

  it('offers no retry on a failure card that names no run', async () => {
    // nit 4: the router refuses a retry without its run, so the button is not drawn on a
    // project-level failure card — a person cannot be led into an answer that must fail.
    harness = createHarness({
      projects: [makeProject()],
      events: [m3Event('router-error', { id: 17, at: 700, hasRun: false })]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    expect(actionButtons(cardFor('This round failed and needs handling'))).toEqual([
      'Mark as handled',
      'Give up'
    ])
  })

  it('routes accept, redo, retry and stop with their own action and target', async () => {
    harness = createHarness({
      projects: [makeProject()],
      runs: [makeRun({ id: 'run-9', cwd: '/work/live', updatedAt: 50, endedAt: null })],
      events: [
        m3Event('evidence-passed', { id: 12, at: 900 }),
        m3Event('router-error', { id: 13, at: 800, hasRun: true }),
        m3Event('interrupted', { id: 14, at: 700, hasRun: true }),
        m3Event('stalled', { id: 16, at: 600 })
      ]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(buttonNamed(cardFor('Evidence passed, ready for you'), 'Accept the output'))
    await waitFor(() => {
      expect(harness.api.steward.humanAction).toHaveBeenLastCalledWith({
        action: 'accept-output',
        targetId: 'event:12'
      })
    })
    await act(async () => {})

    // The redo needs a reason; the card asks for it before it answers.
    fireEvent.change(
      cardFor('Evidence passed, ready for you').querySelector('input') as HTMLElement,
      {
        target: { value: '排错日志说明一下' }
      }
    )
    fireEvent.click(buttonNamed(cardFor('Evidence passed, ready for you'), 'Redo with feedback'))
    await waitFor(() => {
      expect(harness.api.steward.humanAction).toHaveBeenLastCalledWith({
        action: 'redo-output',
        targetId: 'event:12',
        feedback: '排错日志说明一下'
      })
    })
    await act(async () => {})

    fireEvent.click(buttonNamed(cardFor('This round failed and needs handling'), 'Retry once'))
    await waitFor(() => {
      expect(harness.api.steward.humanAction).toHaveBeenLastCalledWith({
        action: 'retry-once',
        targetId: 'event:13'
      })
    })
    await act(async () => {})

    fireEvent.click(buttonNamed(cardFor('Process state unknown (it may still be running)'), 'Stop'))
    await waitFor(() => {
      expect(harness.api.steward.humanAction).toHaveBeenLastCalledWith({
        action: 'stop-run',
        targetId: 'event:14'
      })
    })
    await act(async () => {})

    fireEvent.click(buttonNamed(cardFor('No progress for 2 hours'), 'Ask it to stop'))
    await waitFor(() => {
      expect(harness.api.steward.humanAction).toHaveBeenLastCalledWith({
        action: 'stop-run',
        targetId: 'event:16'
      })
    })
    expect(harness.api.steward.setDecisionHandled).not.toHaveBeenCalled()
  })

  it('still answers M2’s failed launch with the marker, not the router', async () => {
    harness = createHarness({ projects: [makeProject()], events: [makeEvent({ id: 42 })] })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    const card = cardFor('Launch failed')
    expect(actionButtons(card)).toEqual(['Mark as handled'])
    fireEvent.click(buttonNamed(card, 'Mark as handled'))

    await waitFor(() => {
      expect(harness.api.steward.setDecisionHandled).toHaveBeenCalledWith({
        projectEventId: 42,
        handled: true
      })
    })
    expect(harness.api.steward.humanAction).not.toHaveBeenCalled()
  })

  it('names a refused answer and keeps the card on screen', async () => {
    harness = createHarness({
      projects: [makeProject()],
      events: [m3Event('stalled', { id: 16 })]
    })
    harness.api.steward.humanAction.mockResolvedValue({
      error: { code: 'steward_action_refused' }
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(buttonNamed(cardFor('No progress for 2 hours'), 'Mark as handled'))

    await waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        'The steward did not accept this answer, so nothing was recorded.'
      )
    })
    expect(pendingItems()).toHaveLength(1)
  })

  it('shows the steward’s decisions on the 接班会 tab', async () => {
    harness = createHarness({ projects: [makeProject()] })
    window.api = harness.api as unknown as Window['api']
    render(<StewardPage />)
    await act(async () => {})
    const tab = [...document.querySelectorAll('[role="tab"]')].find(
      (candidate) => candidate.textContent === 'Briefing'
    )
    fireEvent.click(tab as HTMLElement)
    await waitFor(() => {
      expect(harness.api.steward.listDecisions).toHaveBeenCalledWith({ limit: 50 })
    })
  })

  it('shows an M3 card’s detail as readable evidence, not as its JSON payload', async () => {
    harness = createHarness({
      projects: [makeProject()],
      events: [
        m3Event('decision-pending', {
          id: 7,
          at: 900,
          payload: JSON.stringify({ detail: 'the goal needs acceptance criteria' })
        })
      ]
    })
    window.api = harness.api as unknown as Window['api']
    await renderDecisions()

    fireEvent.click(toggleOf(cardFor('Needs your call')))
    await waitFor(() => {
      expect(document.body.textContent).toContain('the goal needs acceptance criteria')
    })
    expect(document.body.textContent).not.toContain('{"detail"')
    expect(document.body.textContent).not.toContain('"detail"')
  })
})
