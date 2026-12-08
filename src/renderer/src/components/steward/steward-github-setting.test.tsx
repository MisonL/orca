// @vitest-environment happy-dom

/**
 * GitHub watches (§5.2): the block that turns polling on and edits its repositories.
 *
 * The rules pinned here are the ones a person would notice being wrong: the switch never invents a
 * poll cadence, the interval commits when the field is left rather than mid-word, an empty interval
 * means “take the default” (the key is absent), a watch row reaches the profile only once its
 * repository parses — an empty or malformed one would make the poller report a config card instead
 * of polling — and a hand-edited value the ledger cannot run is shown, not silently dropped.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { StewardGithubSettings } from '../../../../shared/steward-settings-types'
import { StewardGithubSetting } from './steward-github-setting'

type ProjectOption = { id: string; displayName: string }

const PROJECTS: ProjectOption[] = [
  { id: 'p1', displayName: 'atlas' },
  { id: 'p2', displayName: 'beacon' }
]

let onChange: Mock<(next: StewardGithubSettings) => void | Promise<void>>

/** The element a test just asked for; a miss is the test's own bug, not the component's. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('the element this test needs is missing')
  }
  return value
}

function Harness({
  initial,
  projects = PROJECTS
}: {
  initial: StewardGithubSettings | undefined
  projects?: ProjectOption[]
}): React.JSX.Element {
  const [github, setGithub] = useState(initial)
  return (
    <StewardGithubSetting
      github={github}
      projects={projects}
      onChange={(next) => {
        onChange(next)
        setGithub(next)
      }}
    />
  )
}

function renderBlock(initial: StewardGithubSettings | undefined, projects?: ProjectOption[]) {
  return render(<Harness initial={initial} projects={projects} />)
}

function checkboxes(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('button[role="checkbox"]'))
}

function repoInputs(container: HTMLElement): HTMLInputElement[] {
  // A row now holds three text fields; only the repository one is named "Repository …".
  return Array.from(container.querySelectorAll<HTMLInputElement>('input[aria-label^="Repository"]'))
}

function numberInputs(container: HTMLElement): HTMLInputElement[] {
  return Array.from(container.querySelectorAll<HTMLInputElement>('input[type="number"]'))
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  onChange = vi.fn()
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('StewardGithubSetting switch and interval', () => {
  it('starts off for a profile that never configured watches, and turns polling on', () => {
    const { container } = renderBlock(undefined)
    const [enabled] = checkboxes(container)
    expect(enabled?.getAttribute('aria-checked')).toBe('false')
    // Nothing to edit while polling is off.
    expect(numberInputs(container)).toHaveLength(0)
    expect(repoInputs(container)).toHaveLength(0)

    fireEvent.click(must(enabled))
    // Mutation: invent a cadence and watches → a stored block the poller would start acting on.
    expect(onChange).toHaveBeenCalledWith({ enabled: true })
    expect(numberInputs(container)).toHaveLength(1)
  })

  it('keeps the configured watches and interval when the switch flips', () => {
    const watches = [{ projectId: 'p1', repo: 'acme/app' }]
    const { container } = renderBlock({ enabled: false, pollMinutes: 7, watches })

    fireEvent.click(must(checkboxes(container)[0]))
    expect(onChange).toHaveBeenCalledWith({ enabled: true, pollMinutes: 7, watches })
  })

  it('shows the design cadence and commits a new interval on blur', () => {
    const { container } = renderBlock({ enabled: true })
    const [interval] = numberInputs(container)
    expect(interval?.value).toBe('5')

    fireEvent.change(must(interval), { target: { value: '7' } })
    // Typing alone writes nothing: "7" may grow into "75".
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.blur(must(interval))
    expect(onChange).toHaveBeenCalledWith({ enabled: true, pollMinutes: 7 })
  })

  it('treats an emptied interval as the default and a nonsense one as no write', () => {
    const { container } = renderBlock({ enabled: true, pollMinutes: 7 })
    const [interval] = numberInputs(container)

    fireEvent.change(must(interval), { target: { value: '' } })
    fireEvent.blur(must(interval))
    expect(onChange).toHaveBeenCalledWith({ enabled: true })

    onChange.mockClear()
    fireEvent.change(must(interval), { target: { value: '0' } })
    fireEvent.blur(must(interval))
    expect(onChange).not.toHaveBeenCalled()
    // The field snaps back to what is stored.
    expect(must(numberInputs(container)[0]).value).toBe('5')
  })
})

describe('StewardGithubSetting watches', () => {
  it('adds a watch only once its repository parses', () => {
    const { getByRole, container } = renderBlock({ enabled: true })
    fireEvent.click(getByRole('button', { name: 'Add a watch' }))
    // The draft row exists but is not written: an empty repo would make the poller report a config card.
    const [draft] = repoInputs(container)
    expect(draft).toBeDefined()
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(must(draft), { target: { value: 'nope' } })
    fireEvent.keyDown(must(draft), { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
    expect(container.textContent).toContain('owner/repo')

    fireEvent.change(must(draft), { target: { value: ' acme/app ' } })
    fireEvent.keyDown(must(draft), { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app' }]
    })
  })

  it('does not open a second row for a repository the profile already watches', () => {
    const watches = [{ projectId: 'p1', repo: 'acme/app' }]
    const { getByRole, container } = renderBlock({ enabled: true, watches })
    fireEvent.click(getByRole('button', { name: 'Add a watch' }))
    // Row 0 is the stored watch; the second field is the draft row.
    const draft = must(repoInputs(container)[1])
    fireEvent.change(draft, { target: { value: 'github.com/acme/app' } })
    fireEvent.keyDown(draft, { key: 'Enter' })
    // A different spelling, one repository: the runtime dedupes by the parsed ref, so the guard
    // resolves too. The draft stays open with its hint — closing it would read as "saved".
    expect(onChange).not.toHaveBeenCalled()
    expect(repoInputs(container)).toHaveLength(2)
    expect(container.textContent).toContain('Already watched')
  })

  it('lets a draft be cancelled without writing anything', () => {
    const { getByRole, container } = renderBlock({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app' }]
    })
    fireEvent.click(getByRole('button', { name: 'Add a watch' }))
    expect(repoInputs(container)).toHaveLength(2)
    fireEvent.click(getByRole('button', { name: 'Cancel' }))
    expect(repoInputs(container)).toHaveLength(1)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('does not flag an empty draft before anything was typed', () => {
    const { getByRole, container } = renderBlock({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app' }]
    })
    fireEvent.click(getByRole('button', { name: 'Add a watch' }))
    expect(container.textContent).not.toContain('Write the repository as')
  })

  it('rewrites one row without dropping the others', () => {
    const watches = [
      { projectId: 'p1', repo: 'acme/app' },
      { projectId: 'p2', repo: 'acme/tools', ci: false as const }
    ]
    const { container } = renderBlock({ enabled: true, watches })
    const first = must(repoInputs(container)[0])

    fireEvent.change(first, { target: { value: 'acme/renamed' } })
    fireEvent.blur(first)
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [
        { projectId: 'p1', repo: 'acme/renamed' },
        { projectId: 'p2', repo: 'acme/tools', ci: false }
      ]
    })
  })

  it('keeps a draft that would duplicate another row instead of writing it', () => {
    const watches = [
      { projectId: 'p1', repo: 'acme/app' },
      { projectId: 'p1', repo: 'acme/tools' }
    ]
    const { container } = renderBlock({ enabled: true, watches })
    const second = must(repoInputs(container)[1])

    fireEvent.change(second, { target: { value: 'acme/app' } })
    fireEvent.blur(second)
    expect(onChange).not.toHaveBeenCalled()
    // The typed value stays visible so the person can correct it; nothing was written.
    expect(must(repoInputs(container)[1]).value).toBe('acme/app')
    // And the refusal is visible — a row that looks saved but was not is the failure mode this
    // guards against.
    expect(container.textContent).toContain('Already watched')
  })

  it('refuses the same repository under another project, where the runtime ignores the row', () => {
    const watches = [
      { projectId: 'p1', repo: 'acme/app' },
      { projectId: 'p2', repo: 'acme/tools' }
    ]
    const { container } = renderBlock({ enabled: true, watches })
    const second = must(repoInputs(container)[1])

    fireEvent.change(second, { target: { value: 'acme/app' } })
    fireEvent.blur(second)
    // planWatches dedupes by repository across all projects and keeps the first row, so a second
    // project's row for the same repository would never poll; the events would keep going to p1.
    expect(onChange).not.toHaveBeenCalled()
    expect(must(repoInputs(container)[1]).value).toBe('acme/app')
  })

  it('selects which issues count: labels commit as a trimmed list and clear to nothing', () => {
    const watches = [{ projectId: 'p1', repo: 'acme/app' }]
    const { container } = renderBlock({ enabled: true, watches })
    const labels = must(container.querySelector<HTMLInputElement>('input[aria-label^="Labels"]'))
    expect(labels.value).toBe('')

    fireEvent.change(labels, { target: { value: ' bug , p1 ,, ' } })
    // Typing alone writes nothing.
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.blur(labels)
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app', labels: ['bug', 'p1'] }]
    })

    onChange.mockClear()
    const stored = must(container.querySelector<HTMLInputElement>('input[aria-label^="Labels"]'))
    // The stored list renders back as text; clearing it removes the key, which accepts every issue.
    expect(stored.value).toBe('bug, p1')
    fireEvent.change(stored, { target: { value: '' } })
    fireEvent.blur(stored)
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app' }]
    })
  })

  it('narrows who may drive it: authors commit as a list and clear to anyone', () => {
    const watches = [{ projectId: 'p1', repo: 'acme/app', actors: ['alice'] }]
    const { container } = renderBlock({ enabled: true, watches })
    const authors = must(
      container.querySelector<HTMLInputElement>('input[aria-label^="Allowed authors"]')
    )
    expect(authors.value).toBe('alice')

    fireEvent.change(authors, { target: { value: 'alice, bob' } })
    fireEvent.blur(authors)
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app', actors: ['alice', 'bob'] }]
    })

    onChange.mockClear()
    const stored = must(
      container.querySelector<HTMLInputElement>('input[aria-label^="Allowed authors"]')
    )
    fireEvent.change(stored, { target: { value: '' } })
    fireEvent.blur(stored)
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app' }]
    })
  })

  it('stores ci only when it is off, so the default stays the absent key', () => {
    const watches = [{ projectId: 'p1', repo: 'acme/app' }]
    const { container } = renderBlock({ enabled: true, watches })
    // The single checkbox after the master switch is this row's default-branch toggle.
    const [, ciBox] = checkboxes(container)
    expect(ciBox?.getAttribute('aria-checked')).toBe('true')

    fireEvent.click(must(ciBox))
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app', ci: false }]
    })

    onChange.mockClear()
    fireEvent.click(must(checkboxes(container)[1]))
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p1', repo: 'acme/app' }]
    })
  })

  it('keeps a hand-edited repository visible with an inline warning instead of dropping it', () => {
    const watches = [{ projectId: 'p1', repo: 'not a repo' }]
    const { container } = renderBlock({ enabled: true, watches })
    const [input] = repoInputs(container)
    // Mutation: drop or blank the row → the person's profile no longer says what is wrong.
    expect(input?.value).toBe('not a repo')
    expect(container.textContent).toContain('owner/repo')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows a stored project the ledger no longer holds instead of rewriting it', () => {
    const watches = [{ projectId: 'gone', repo: 'acme/app' }]
    const { container } = renderBlock({ enabled: true, watches })
    const select = must(container.querySelector<HTMLSelectElement>('select'))
    expect(select.value).toBe('gone')
    expect(container.textContent).toContain('gone')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('writes the project chosen for a row', () => {
    const watches = [{ projectId: 'p1', repo: 'acme/app' }]
    const { container } = renderBlock({ enabled: true, watches })
    const select = must(container.querySelector<HTMLSelectElement>('select'))

    fireEvent.change(select, { target: { value: 'p2' } })
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p2', repo: 'acme/app' }]
    })
  })

  it('removes a watch by its row', () => {
    const watches = [
      { projectId: 'p1', repo: 'acme/app' },
      { projectId: 'p2', repo: 'acme/tools' }
    ]
    const { getAllByRole } = renderBlock({ enabled: true, watches })
    fireEvent.click(must(getAllByRole('button', { name: /Remove watch/ })[0]))
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      watches: [{ projectId: 'p2', repo: 'acme/tools' }]
    })
  })

  it('refuses to open a draft when the ledger holds no project', () => {
    const { getByRole, container } = renderBlock({ enabled: true }, [])
    expect(getByRole('button', { name: 'Add a watch' }).hasAttribute('disabled')).toBe(true)
    expect(container.textContent).toContain('project')
  })
})
