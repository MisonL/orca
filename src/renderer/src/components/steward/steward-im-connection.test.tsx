// @vitest-environment happy-dom

/**
 * One IM connection (§5.3), as a person edits it inside the settings pane.
 *
 * The rules pinned here mirror what the runtime does with the same block: `source|tenant|appId` is
 * the connection's identity (a duplicate would never start), the transport is a consequence of the
 * platform rather than a free choice (each source has exactly one transport this build can start),
 * and every text field commits on blur but refuses to blank a stored value — the runtime reads the
 * profile live, so an accidental empty field would silently disconnect a platform. Bindings resolve
 * per chat (`projects.find(chats.includes(chat))`), so two bindings for one project are legitimate
 * and are not collapsed.
 */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type {
  StewardImConnection,
  StewardImProjectBinding
} from '../../../../shared/steward-settings-types'
import { StewardImConnectionCard } from './steward-im-connection'

type ProjectOption = { id: string; displayName: string }

const PROJECTS: ProjectOption[] = [
  { id: 'p1', displayName: 'atlas' },
  { id: 'p2', displayName: 'beacon' }
]

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('the element this test needs is missing')
  }
  return value
}

function binding(overrides: Partial<StewardImProjectBinding> = {}): StewardImProjectBinding {
  return {
    projectId: 'p1',
    chats: ['C-atlas'],
    allowFrom: [{ kind: 'slack-user-id', value: 'U1' }],
    ...overrides
  }
}

function connection(overrides: Partial<StewardImConnection> = {}): StewardImConnection {
  return {
    id: 'team-a',
    source: 'slack',
    transport: 'slack-socket-mode',
    tenant: 'T-team',
    appId: 'B-bot',
    credentialRef: 'team-a',
    projects: [binding()],
    ...overrides
  }
}

let onChange: Mock<(next: StewardImConnection) => boolean>
let onRemove: Mock<() => void>

function Harness({
  initial,
  projects = PROJECTS
}: {
  initial: StewardImConnection
  projects?: ProjectOption[]
}): React.JSX.Element {
  const [value, setValue] = useState(initial)
  return (
    <StewardImConnectionCard
      connection={value}
      projects={projects}
      onChange={(next) => {
        onChange(next)
        setValue(next)
        return true
      }}
      onRemove={onRemove}
    />
  )
}

function renderCard(initial: StewardImConnection, projects?: ProjectOption[]) {
  return render(<Harness initial={initial} projects={projects} />)
}

function inputByLabel(container: HTMLElement, label: string): HTMLInputElement {
  return must(container.querySelector<HTMLInputElement>(`input[aria-label^="${label}"]`))
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  onChange = vi.fn(() => true)
  onRemove = vi.fn()
})

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('StewardImConnectionCard fields', () => {
  it('renders the stored fields and the transport as read-only text', () => {
    const { container } = renderCard(connection())
    expect(inputByLabel(container, 'Name').value).toBe('team-a')
    expect(inputByLabel(container, 'Tenant').value).toBe('T-team')
    expect(inputByLabel(container, 'Bot').value).toBe('B-bot')
    expect(inputByLabel(container, 'Credential entry').value).toBe('team-a')
    // Transport is derived from the platform, never a free choice this build could start otherwise.
    expect(container.textContent).toContain('slack-socket-mode')
  })

  it('commits a field on blur', () => {
    const { container } = renderCard(connection())
    const tenant = inputByLabel(container, 'Tenant')
    fireEvent.change(tenant, { target: { value: 'T-renamed' } })
    // Typing alone writes nothing.
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.blur(tenant)
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ tenant: 'T-renamed' }))
  })

  it('reverts an emptied field instead of disconnecting the platform', () => {
    const { container } = renderCard(connection())
    const tenant = inputByLabel(container, 'Tenant')
    fireEvent.change(tenant, { target: { value: '' } })
    fireEvent.blur(tenant)
    // Mutation: write the empty string -> the runtime's live read loses the connection's identity.
    expect(onChange).not.toHaveBeenCalled()
    expect(
      must(container.querySelector<HTMLInputElement>('input[aria-label="Tenant"]')).value
    ).toBe('T-team')
  })

  it('turns a platform change into that platform’s transport', () => {
    const { container } = renderCard(connection())
    const source = must(container.querySelector<HTMLSelectElement>('select[aria-label="Platform"]'))
    fireEvent.change(source, { target: { value: 'wecom' } })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'wecom', transport: 'wecom-long-connection' })
    )
  })

  it('shows a stored transport this build cannot start without rewriting it', () => {
    const { container } = renderCard(
      connection({ source: 'wecom', transport: 'wecom-callback', tenant: 'corp', appId: 'BotID' })
    )
    // The runtime documents the callback transport as deferred; the person's stored value stays
    // visible (and untouched) rather than being silently replaced by a working one.
    expect(container.textContent).toContain('wecom-callback')
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('StewardImConnectionCard bindings', () => {
  it('adds a project binding with empty chats and no allowed senders', () => {
    const { getByRole } = renderCard(connection({ projects: [] }))
    fireEvent.click(getByRole('button', { name: 'Add project' }))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        projects: [{ projectId: 'p1', chats: [], allowFrom: [] }]
      })
    )
  })

  it('commits the project chosen for a binding', () => {
    const { container } = renderCard(connection())
    const select = must(container.querySelector<HTMLSelectElement>('select[aria-label="Project"]'))
    fireEvent.change(select, { target: { value: 'p2' } })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ projects: [expect.objectContaining({ projectId: 'p2' })] })
    )
  })

  it('parses the chats field as a trimmed, comma-separated list', () => {
    const { container } = renderCard(connection())
    const chats = inputByLabel(container, 'Chats')
    fireEvent.change(chats, { target: { value: ' C-new , D-2 ,, ' } })
    fireEvent.blur(chats)
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        projects: [expect.objectContaining({ chats: ['C-new', 'D-2'] })]
      })
    )
  })

  it('treats an emptied chats field as accepting no chat', () => {
    const { container } = renderCard(connection())
    const chats = inputByLabel(container, 'Chats')
    fireEvent.change(chats, { target: { value: '' } })
    fireEvent.blur(chats)
    // Empty is meaningful here: the binding stays (the project keeps its allowed senders) but no
    // conversation is accepted until one is listed again.
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ projects: [expect.objectContaining({ chats: [] })] })
    )
  })

  it('adds a sender with the platform’s own principal kind', () => {
    const { getByRole } = renderCard(connection())
    fireEvent.click(getByRole('button', { name: 'Add sender' }))
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        projects: [
          expect.objectContaining({
            allowFrom: [
              { kind: 'slack-user-id', value: 'U1' },
              { kind: 'slack-user-id', value: '' }
            ]
          })
        ]
      })
    )
  })

  it('commits a sender kind', () => {
    const { container } = renderCard(connection())
    const kind = must(
      container.querySelector<HTMLSelectElement>('select[aria-label^="Sender kind"]')
    )
    fireEvent.change(kind, { target: { value: 'dingtalk-staff-id' } })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        projects: [
          expect.objectContaining({ allowFrom: [{ kind: 'dingtalk-staff-id', value: 'U1' }] })
        ]
      })
    )
  })

  it('commits a sender value and reverts an emptied one', () => {
    const { container } = renderCard(connection())
    const value = inputByLabel(container, 'Sender id')
    fireEvent.change(value, { target: { value: ' U2 ' } })
    fireEvent.blur(value)
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        projects: [expect.objectContaining({ allowFrom: [{ kind: 'slack-user-id', value: 'U2' }] })]
      })
    )

    onChange.mockClear()
    fireEvent.change(
      must(container.querySelector<HTMLInputElement>('input[aria-label^="Sender id"]')),
      {
        target: { value: '' }
      }
    )
    fireEvent.blur(
      must(container.querySelector<HTMLInputElement>('input[aria-label^="Sender id"]'))
    )
    expect(onChange).not.toHaveBeenCalled()
  })

  it('removes a sender row', () => {
    const { container } = renderCard(
      connection({
        projects: [
          binding({
            allowFrom: [
              { kind: 'slack-user-id', value: 'U1' },
              { kind: 'slack-user-id', value: 'U2' }
            ]
          })
        ]
      })
    )
    fireEvent.click(
      must(container.querySelector<HTMLElement>('button[aria-label="Remove sender: U1"]'))
    )
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        projects: [expect.objectContaining({ allowFrom: [{ kind: 'slack-user-id', value: 'U2' }] })]
      })
    )
  })

  it('removes a binding row', () => {
    const { container } = renderCard(
      connection({ projects: [binding(), binding({ projectId: 'p2', chats: ['C-tools'] })] })
    )
    fireEvent.click(
      must(container.querySelector<HTMLElement>('button[aria-label="Remove project binding: p1"]'))
    )
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ projects: [expect.objectContaining({ projectId: 'p2' })] })
    )
  })

  it('keeps two bindings for the same project: resolution is per chat, not per project', () => {
    const { container } = renderCard(
      connection({
        projects: [
          binding({ chats: ['C-atlas'] }),
          binding({ chats: ['C-atlas-ops'], allowFrom: [] })
        ]
      })
    )
    // Both rows render their own chats; nothing collapses them.
    const chats = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[aria-label^="Chats"]')
    )
    expect(chats.map((input) => input.value)).toEqual(['C-atlas', 'C-atlas-ops'])
  })

  it('calls onRemove from the remove button', () => {
    const { container } = renderCard(connection())
    fireEvent.click(
      must(container.querySelector<HTMLElement>('button[aria-label="Remove connection: team-a"]'))
    )
    expect(onRemove).toHaveBeenCalled()
  })
})
