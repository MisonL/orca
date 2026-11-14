// @vitest-environment happy-dom

/**
 * 交给管家 (design §2.1, §6): the message entry sends exactly the words and the project, refuses to send
 * nothing, and says only what it knows — that the steward will judge it, never that it was dispatched.
 * What survives a tab switch is asserted on `StewardPage`, which owns the draft.
 */

import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StewardProjectView } from '../../../../shared/steward-view-types'
import { StewardMessageComposer } from './steward-message-composer'

function makeProject(overrides: Partial<StewardProjectView> = {}): StewardProjectView {
  return {
    id: 'project-1',
    worktreeId: 'repo::/repo/app',
    kind: 'git',
    permissionLevel: 'standard',
    createdAt: 1,
    ...overrides
  }
}

function stubSubmit(result: unknown) {
  const submitMessage = vi.fn(async () => result)
  vi.stubGlobal('window', { api: { steward: { submitMessage } } })
  return submitMessage
}

/** The composer as the page hosts it: the draft and the project are props it reports back up. */
function Composer(props: {
  projects?: readonly StewardProjectView[]
  draft?: string
  projectId?: string | null
  onDraftChange?: (text: string) => void
  onProjectChange?: (projectId: string | null) => void
}) {
  return (
    <StewardMessageComposer
      projects={props.projects ?? [makeProject()]}
      draft={props.draft ?? ''}
      projectId={props.projectId ?? null}
      onDraftChange={props.onDraftChange ?? (() => undefined)}
      onProjectChange={props.onProjectChange ?? (() => undefined)}
    />
  )
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('StewardMessageComposer', () => {
  it('sends exactly the chosen project and the text, then clears and says what it knows', async () => {
    const submitMessage = stubSubmit({ ok: true })
    const onDraftChange = vi.fn()
    const { container, getByRole, getByText } = render(
      <Composer
        projects={[
          makeProject({ id: 'project-1', worktreeId: 'repo::/repo/one' }),
          makeProject({ id: 'project-2', worktreeId: 'repo::/repo/two' })
        ]}
        draft="  fix the flaky test  "
        projectId="project-2"
        onDraftChange={onDraftChange}
      />
    )

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Hand it over' }))
    })

    // Verbatim: the words are the person's, and main trims only to decide emptiness.
    expect(submitMessage).toHaveBeenCalledWith({
      projectId: 'project-2',
      text: '  fix the flaky test  '
    })
    expect(onDraftChange).toHaveBeenCalledWith('')
    expect(getByText(/the steward will judge it/)).toBeTruthy()
    // It never claims a dispatch: the judgement arrives as a card, and this only said so.
    expect(container.textContent).not.toContain('Dispatched')
  })

  it('selects the only project by itself', async () => {
    const submitMessage = stubSubmit({ ok: true })
    const { getByRole } = render(<Composer draft="do it" />)

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Hand it over' }))
    })

    expect(submitMessage).toHaveBeenCalledWith({ projectId: 'project-1', text: 'do it' })
  })

  it('disables sending for blank text and with no project at all', () => {
    stubSubmit({ ok: true })
    const blank = render(<Composer draft="   " />)
    expect(blank.getByRole('button', { name: 'Hand it over' })).toHaveProperty('disabled', true)
    blank.unmount()

    const none = render(<Composer projects={[]} draft="do it" />)
    expect(none.getByRole('button', { name: 'Hand it over' })).toHaveProperty('disabled', true)
    expect(none.getByText('There is no project yet.')).toBeTruthy()
    expect(none.getByRole('textbox')).toHaveProperty('disabled', true)
  })

  it('asks for a project when there is more than one and none is chosen', () => {
    // N-S7: sending is refused so nothing goes to a project the person did not pick, but a disabled
    // button with no explanation reads as a broken form.
    stubSubmit({ ok: true })
    const { getByRole, getByText, queryByText, unmount } = render(
      <Composer
        projects={[
          makeProject(),
          makeProject({ id: 'project-2', worktreeId: 'repo::/repo/other' })
        ]}
        draft="do it"
      />
    )
    expect(getByRole('button', { name: 'Hand it over' })).toHaveProperty('disabled', true)
    expect(getByText('Choose a project first.')).toBeTruthy()
    unmount()

    // One project is no choice: the composer picks it and says nothing extra.
    const single = render(<Composer projects={[makeProject()]} draft="do it" />)
    expect(queryByText('Choose a project first.')).toBeNull()
    expect(single.getByRole('combobox')).toHaveProperty('value', 'project-1')
  })

  it('sends on Enter and leaves Shift+Enter to a new line', async () => {
    const submitMessage = stubSubmit({ ok: true })
    const { getByRole } = render(<Composer draft="first" />)
    const field = getByRole('textbox')

    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
    })
    expect(submitMessage).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter' })
    })
    expect(submitMessage).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['steward_router_unavailable', 'The steward is not running, so this answer was not recorded.'],
    ['steward_action_refused', 'The steward did not accept this answer, so nothing was recorded.'],
    ['steward_invalid_input', 'That answer could not be read, so nothing was recorded.'],
    [
      'steward_project_not_found',
      'The ledger no longer knows this project, so nothing was recorded.'
    ]
  ])('names a refused send by its code (%s)', async (code, copy) => {
    stubSubmit({ error: { code } })
    const onDraftChange = vi.fn()
    const { getByRole, getByText } = render(
      <Composer draft="do it" onDraftChange={onDraftChange} />
    )

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'Hand it over' }))
    })

    expect(getByText(copy)).toBeTruthy()
    // A refused message keeps its words.
    expect(onDraftChange).not.toHaveBeenCalled()
  })

  it('reports the project choice upward and shows the worktree name', () => {
    stubSubmit({ ok: true })
    const onProjectChange = vi.fn()
    const { getByRole, getByText } = render(
      <Composer
        projects={[
          makeProject({ id: 'project-1', worktreeId: 'repo::/repo/one' }),
          makeProject({ id: 'project-2', worktreeId: 'repo::/repo/two' })
        ]}
        onProjectChange={onProjectChange}
      />
    )

    expect(getByText('one')).toBeTruthy()
    expect(getByText('two')).toBeTruthy()
    fireEvent.change(getByRole('combobox'), { target: { value: 'project-1' } })
    expect(onProjectChange).toHaveBeenCalledWith('project-1')
  })
})
