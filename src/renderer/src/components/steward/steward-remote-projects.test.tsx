// @vitest-environment happy-dom

/**
 * §6.4's per-project controls: each row is named by the host's path-free name (the ref as the
 * fallback for a host that predates it), a paused project says so and offers resume, and every
 * control sends that project's own ref — never the instance's global pause.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  StewardRemoteControlArg,
  StewardRemoteProject
} from '../../../../shared/steward-remote-types'
import { StewardRemoteProjects } from './steward-remote-projects'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function project(overrides: Partial<StewardRemoteProject> = {}): StewardRemoteProject {
  return {
    projectRef: 'ref-cccccccccccccccccccccccccccccc',
    displayName: 'atlas',
    kind: 'git',
    permissionLevel: 'standard',
    autoPaused: false,
    createdAt: 2,
    ...overrides
  }
}

function buttonIn(container: Element): Element {
  const button = container.querySelector('button')
  if (button === null) {
    throw new Error('the project row has no control button')
  }
  return button
}

describe('StewardRemoteProjects', () => {
  it('renders nothing when the host lists no projects', () => {
    const { container } = render(<StewardRemoteProjects projects={[]} control={vi.fn()} />)
    expect(container.firstChild).toBeNull()
  })

  it('pauses a project until this client’s next local midnight, naming its ref', () => {
    // Fake timers pin the deadline: "tomorrow" is computed from a fixed instant, not the wall clock.
    vi.useFakeTimers({ now: new Date('2026-11-24T10:00:00Z') })
    const control = vi.fn<(arg: StewardRemoteControlArg) => void>()
    const { container } = render(<StewardRemoteProjects projects={[project()]} control={control} />)
    const row = container.querySelector('[data-steward-remote-project]')
    expect(row?.textContent).toContain('atlas')
    // A running row says so structurally and carries no paused marker.
    expect(row?.getAttribute('data-paused')).toBe('false')
    expect(row?.textContent).not.toContain('Paused')
    // The name rides the visible wording (WCAG 2.5.3: speech input matches what is on screen).
    expect(buttonIn(container).textContent).toBe('Pause atlas until tomorrow')
    const before = Date.now()
    fireEvent.click(buttonIn(container))
    // Mutation: send pause-global → one project's pause becomes the whole instance's.
    expect(control).toHaveBeenCalledTimes(1)
    const call = control.mock.calls[0]?.[0]
    expect(call?.action).toBe('pause-project')
    expect(call !== undefined && 'projectRef' in call ? call.projectRef : null).toBe(
      'ref-cccccccccccccccccccccccccccccc'
    )
    // The same daily deadline the global pause uses, judged on this client's clock.
    const until = new Date(call !== undefined && 'until' in call ? call.until : 0)
    expect(until.getHours()).toBe(0)
    expect(until.getTime()).toBeGreaterThan(before)
  })

  it('marks a paused project and offers its resume', () => {
    const control = vi.fn<(arg: StewardRemoteControlArg) => void>()
    const { container } = render(
      <StewardRemoteProjects projects={[project({ autoPaused: true })]} control={control} />
    )
    const row = container.querySelector('[data-steward-remote-project]')
    // Mutation: keep offering pause on a paused project → the only offered action extends a pause
    // nobody asked to extend.
    expect(row?.getAttribute('data-paused')).toBe('true')
    expect(row?.textContent).toContain('Paused')
    expect(buttonIn(container).textContent).toBe('Resume atlas now')
    fireEvent.click(buttonIn(container))
    expect(control).toHaveBeenCalledWith({
      action: 'resume-project',
      projectRef: 'ref-cccccccccccccccccccccccccccccc'
    })
  })

  it('binds every row’s control to that row’s own ref', () => {
    const control = vi.fn<(arg: StewardRemoteControlArg) => void>()
    const { container } = render(
      <StewardRemoteProjects
        projects={[project(), project({ projectRef: 'ref-dddd', displayName: 'build' })]}
        control={control}
      />
    )
    const rows = container.querySelectorAll('[data-steward-remote-project]')
    expect(rows).toHaveLength(2)
    const second = rows[1]?.querySelector('button')
    if (second === null || second === undefined) {
      throw new Error('the second row has no control button')
    }
    fireEvent.click(second)
    // Mutation: wire every row to projects[0].projectRef → the second row pauses the first project.
    expect(control).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'pause-project', projectRef: 'ref-dddd' })
    )
  })

  it('falls back to the ref when the host sends no display name', () => {
    const { displayName: _omitted, ...olderHost } = project()
    const { container } = render(<StewardRemoteProjects projects={[olderHost]} control={vi.fn()} />)
    // Mutation: render an empty name for an older host → its projects are blank rows no one can
    // identify, though the ref still names them.
    expect(container.querySelector('[data-steward-remote-project]')?.textContent).toContain(
      'ref-cccccccccccccccccccccccccccccc'
    )
  })

  it('treats an empty display name as no name instead of dropping the row', () => {
    const control = vi.fn<(arg: StewardRemoteControlArg) => void>()
    const { container } = render(
      <StewardRemoteProjects projects={[project({ displayName: '' })]} control={control} />
    )
    // Mutation: render the empty string → the row shows only a marker and a button, nameless.
    const row = container.querySelector('[data-steward-remote-project]')
    expect(row?.textContent).toContain('ref-cccccccccccccccccccccccccccccc')
    expect(buttonIn(container).textContent).toBe(
      'Pause ref-cccccccccccccccccccccccccccccc until tomorrow'
    )
  })
})
