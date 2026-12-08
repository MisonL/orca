// @vitest-environment happy-dom

/**
 * The IM settings block (§5.3): the master switch and the list of platform connections.
 *
 * Rulings pinned here: connections stay editable while the switch is off (configuration is exactly
 * what a person does before turning messaging on), adding a connection writes a complete-shaped row
 * whose blanks the runtime already skips (it reports a missing credential entry and moves on), and a
 * connection edit that would duplicate another connection's `source|tenant|appId` identity is
 * refused — the runtime starts only the first of an identity.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type {
  StewardImConnection,
  StewardImSettings
} from '../../../../shared/steward-settings-types'
import { StewardImSetting } from './steward-im-setting'

type ProjectOption = { id: string; displayName: string }

const PROJECTS: ProjectOption[] = [{ id: 'p1', displayName: 'atlas' }]

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('the element this test needs is missing')
  }
  return value
}

function connection(overrides: Partial<StewardImConnection> = {}): StewardImConnection {
  return {
    id: 'team-a',
    source: 'slack',
    transport: 'slack-socket-mode',
    tenant: 'T-a',
    appId: 'B-a',
    credentialRef: 'team-a',
    projects: [],
    ...overrides
  }
}

let onChange: Mock<(next: StewardImSettings) => void | Promise<void>>

function Harness({ initial }: { initial: StewardImSettings | undefined }): React.JSX.Element {
  const [im, setIm] = useState(initial)
  return (
    <StewardImSetting
      im={im}
      projects={PROJECTS}
      onChange={(next) => {
        onChange(next)
        setIm(next)
      }}
    />
  )
}

function renderBlock(initial: StewardImSettings | undefined) {
  return render(<Harness initial={initial} />)
}

function tenantInputs(container: HTMLElement): HTMLInputElement[] {
  return Array.from(container.querySelectorAll<HTMLInputElement>('input[aria-label="Tenant"]'))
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

describe('StewardImSetting switch', () => {
  it('starts off, and keeps the connections editable while off', () => {
    const { getByRole } = renderBlock(undefined)
    const enabled = getByRole('checkbox', { name: 'Listen on IM' })
    expect(enabled.getAttribute('aria-checked')).toBe('false')
    // Configuration is what a person does *before* the switch; hiding it would force them to open
    // platform connections first.
    expect(getByRole('button', { name: 'Add connection' })).toBeDefined()
  })

  it('turns messaging on without inventing connections', () => {
    const { getByRole } = renderBlock(undefined)
    fireEvent.click(getByRole('checkbox', { name: 'Listen on IM' }))
    expect(onChange).toHaveBeenCalledWith({ enabled: true })
  })

  it('keeps configured connections when the switch flips', () => {
    const connections = [connection()]
    const { getByRole } = renderBlock({ enabled: true, connections })
    fireEvent.click(getByRole('checkbox', { name: 'Listen on IM' }))
    expect(onChange).toHaveBeenCalledWith({ enabled: false, connections })
  })
})

describe('StewardImSetting connections', () => {
  it('adds an inert, complete-shaped connection with a fresh local name', () => {
    const { getByRole } = renderBlock({ enabled: true })
    fireEvent.click(getByRole('button', { name: 'Add connection' }))
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      connections: [
        {
          id: 'connection-1',
          source: 'feishu',
          transport: 'feishu-long-connection',
          tenant: '',
          appId: '',
          credentialRef: '',
          projects: []
        }
      ]
    })
  })

  it('generates the next free local name', () => {
    const { getByRole } = renderBlock({
      enabled: true,
      connections: [connection({ id: 'connection-1' })]
    })
    fireEvent.click(getByRole('button', { name: 'Add connection' }))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        connections: [expect.anything(), expect.objectContaining({ id: 'connection-2' })]
      })
    )
  })

  it('removes a connection by its card', () => {
    const { container } = renderBlock({
      enabled: true,
      connections: [
        connection({ id: 'team-a' }),
        connection({ id: 'team-b', tenant: 'T-b', appId: 'B-b' })
      ]
    })
    fireEvent.click(
      must(container.querySelector<HTMLElement>('button[aria-label="Remove connection: team-a"]'))
    )
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        connections: [expect.objectContaining({ id: 'team-b' })]
      })
    )
  })

  it('renders one editable card per connection', () => {
    const { container } = renderBlock({
      enabled: true,
      connections: [
        connection({ id: 'team-a' }),
        connection({ id: 'team-b', tenant: 'T-b', appId: 'B-b' })
      ]
    })
    expect(tenantInputs(container).map((input) => input.value)).toEqual(['T-a', 'T-b'])
  })

  it('refuses an edit that would duplicate another connection’s identity', () => {
    renderBlock({
      enabled: true,
      // Same platform and bot as team-a: the identity is `source|tenant|appId`, so changing the
      // tenant to T-a makes this edit collide with team-a exactly.
      connections: [connection({ id: 'team-a' }), connection({ id: 'team-b', tenant: 'T-b' })]
    })
    const container = document.body
    const second = must(tenantInputs(container)[1])
    fireEvent.change(second, { target: { value: 'T-a' } })
    fireEvent.blur(second)
    // `source|tenant|appId` is the runtime's identity; starting only the first would silently leave
    // one platform dead, so the duplicate never reaches the profile.
    expect(onChange).not.toHaveBeenCalled()
    // The typed value stays visible for the person to correct.
    expect(must(tenantInputs(container)[1]).value).toBe('T-a')
    // And the refusal says why — a silent snap-back would read as a saved edit.
    expect(container.textContent).toContain('only the first would start')
  })

  it('commits a non-colliding edit through the identity guard', () => {
    const connections = [
      connection({ id: 'team-a' }),
      connection({ id: 'team-b', tenant: 'T-b', appId: 'B-b' })
    ]
    renderBlock({ enabled: true, connections })
    const second = must(tenantInputs(document.body)[1])
    fireEvent.change(second, { target: { value: 'T-new' } })
    fireEvent.blur(second)
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      connections: [connections[0], expect.objectContaining({ id: 'team-b', tenant: 'T-new' })]
    })
  })

  it('composes identity from platform, tenant and bot together', () => {
    const connections = [
      connection({ id: 'team-a', source: 'slack', tenant: 'T-a', appId: 'B-a' }),
      connection({
        id: 'team-b',
        source: 'feishu',
        transport: 'feishu-long-connection',
        tenant: 'T-a',
        appId: 'B-a'
      })
    ]
    renderBlock({ enabled: true, connections })
    const second = must(tenantInputs(document.body)[1])
    fireEvent.change(second, { target: { value: 'T-other' } })
    fireEvent.blur(second)
    // Same tenant and bot on another platform is a different identity; the write must go through
    // (a guard comparing only tenant|appId would refuse it).
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      connections: [connections[0], expect.objectContaining({ tenant: 'T-other' })]
    })
  })

  it('keeps a hand-written duplicate pair editable for changes that do not alter identity', () => {
    const connections = [
      connection({ id: 'team-a', tenant: 'T-same', appId: 'B-same' }),
      connection({ id: 'team-b', tenant: 'T-same', appId: 'B-same' })
    ]
    renderBlock({ enabled: true, connections })
    const second = must(
      document.body.querySelectorAll<HTMLInputElement>('input[aria-label="Name"]')[1]
    )
    fireEvent.change(second, { target: { value: 'team-b2' } })
    fireEvent.blur(second)
    // The pair already collides; refusing every write would lock the person out of fixing it. A
    // rename keeps the identity, so it is not a *new* duplicate and must be written.
    expect(onChange).toHaveBeenCalledWith({
      enabled: true,
      connections: [connections[0], expect.objectContaining({ id: 'team-b2' })]
    })
  })
})
