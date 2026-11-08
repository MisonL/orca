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
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView,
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

function createHarness() {
  const addNote = vi.fn(async (): Promise<StewardWriteResult> => ({ ok: true as const }))
  const api = {
    steward: {
      addNote,
      listRuns: vi.fn(async () => ({ runs: [] })),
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

function renderDetail() {
  return render(
    <StewardProjectDetail
      project={makeProject()}
      displayName="orca"
      runs={[] as StewardRunView[]}
      events={[] as StewardProjectEventView[]}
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
