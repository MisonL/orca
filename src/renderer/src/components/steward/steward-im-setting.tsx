import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { translate } from '@/i18n/i18n'
import { useId, useRef, useState } from 'react'
import type React from 'react'
import type {
  StewardImConnection,
  StewardImSettings
} from '../../../../shared/steward-settings-types'
import { StewardImConnectionCard } from './steward-im-connection'

/**
 * The IM block (§5.3), as a person configures it. Pure props, like the GitHub and budget blocks:
 * the page owns the settings store, this block owns the master switch, the connection list, and the
 * one rule a per-card write can break — two connections may not share `source|tenant|appId`, the
 * runtime's identity (it starts only the first, leaving the second silently dead).
 *
 * Connections stay editable while the switch is off: configuring them is what a person does before
 * opening any platform connection. A newly added connection is written complete-shaped with empty
 * fields; the runtime already skips a connection whose credential entry is missing, and every text
 * field on the card refuses to blank a stored value, so the inert row can only become live through
 * deliberate fills.
 */

function strippedConnection(connection: StewardImConnection): StewardImConnection {
  return {
    id: connection.id,
    source: connection.source,
    transport: connection.transport,
    tenant: connection.tenant,
    appId: connection.appId,
    credentialRef: connection.credentialRef,
    projects: connection.projects.map((binding) => ({
      projectId: binding.projectId,
      chats: [...binding.chats],
      allowFrom: binding.allowFrom.map((sender) => ({ kind: sender.kind, value: sender.value }))
    }))
  }
}

function stripped(settings: StewardImSettings): StewardImSettings {
  const next: StewardImSettings = { enabled: settings.enabled === true }
  if (settings.connections !== undefined) {
    next.connections = settings.connections.map(strippedConnection)
  }
  return next
}

function identityOf(connection: StewardImConnection): string {
  return `${connection.source}|${connection.tenant}|${connection.appId}`
}

function freshConnectionId(existing: readonly StewardImConnection[]): string {
  let n = 1
  while (existing.some((connection) => connection.id === `connection-${n}`)) {
    n += 1
  }
  return `connection-${n}`
}

export function StewardImSetting({
  im,
  projects,
  onChange
}: {
  /** The profile's block, or `undefined` when nobody ever configured one (messaging is off). */
  im: StewardImSettings | undefined
  /** The ledger's projects, as the bindings' choices; an empty list cannot add a binding. */
  projects: readonly { id: string; displayName: string }[]
  /** The page's write. A promise lets this block keep unsent edits across an in-flight write. */
  onChange: (next: StewardImSettings) => Promise<void> | void
}): React.JSX.Element {
  const headingId = useId()
  const enabledId = useId()
  const [pending, setPending] = useState<StewardImSettings | undefined>(undefined)
  const writeSeq = useRef(0)
  const current = pending ?? im ?? {}
  const enabled = current.enabled === true
  const connections = current.connections ?? []

  const write = (next: StewardImSettings): void => {
    const normalized = stripped(next)
    // Nothing changed (a re-typed value, a re-clicked box): a write would only rewrite the profile.
    if (JSON.stringify(normalized) === JSON.stringify(stripped(current))) {
      return
    }
    const seq = writeSeq.current + 1
    writeSeq.current = seq
    setPending(normalized)
    const settle = (): void => {
      if (seq === writeSeq.current) {
        setPending(undefined)
      }
    }
    try {
      const inFlight = onChange(normalized)
      if (inFlight !== undefined && typeof inFlight.then === 'function') {
        void inFlight.then(settle, settle)
        return
      }
    } catch {
      // A synchronous failure leaves the props as the truth; settle below restores them.
    }
    settle()
  }

  const applyConnection = (index: number, next: StewardImConnection): boolean => {
    const nextIdentity = identityOf(next)
    const previous = connections[index]
    const currentIdentity = previous === undefined ? null : identityOf(previous)
    // A hand-edited profile can already hold two connections of one identity; that state stays
    // editable as long as a write does not *introduce* a new duplicate (a rename or a binding edit
    // must not be locked out by a pre-existing collision). The runtime starts only the first
    // connection of an identity, so an identity change into another row's is still refused.
    const duplicated =
      nextIdentity !== currentIdentity &&
      connections.some((connection, at) => at !== index && identityOf(connection) === nextIdentity)
    if (duplicated) {
      return false
    }
    write({
      ...current,
      connections: connections.map((connection, at) => (at === index ? next : connection))
    })
    return true
  }

  // Two cards can share a local name in a hand-written profile; the occurrence suffix keeps their
  // keys unique without hiding either row.
  const seenNames = new Map<string, number>()

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h3 id={headingId} className="text-xs font-medium text-foreground">
        {translate('auto.components.steward.steward.settings.im.title', 'IM bots')}
      </h3>
      <div className="flex items-start gap-2">
        <Checkbox
          id={enabledId}
          checked={enabled}
          onCheckedChange={(value) => write({ ...current, enabled: value === true })}
        />
        <div className="space-y-0.5">
          <label htmlFor={enabledId} className="text-xs font-medium text-foreground">
            {translate('auto.components.steward.steward.settings.im.enable', 'Listen on IM')}
          </label>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.steward.steward.settings.im.enableHint',
              'Off by default: no platform connection is opened. Connections stay editable while off.'
            )}
          </p>
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium text-foreground">
          {translate('auto.components.steward.steward.settings.im.connections', 'Connections')}
        </p>
        {connections.length === 0 ? (
          <p className="text-[11px] text-muted-foreground">
            {translate('auto.components.steward.steward.settings.im.empty', 'No connection yet.')}
          </p>
        ) : null}
        {connections.map((connection, index) => {
          const occurrence = (seenNames.get(connection.id) ?? 0) + 1
          seenNames.set(connection.id, occurrence)
          return (
            <StewardImConnectionCard
              key={occurrence === 1 ? connection.id : `${connection.id}#${occurrence}`}
              connection={connection}
              projects={projects}
              onChange={(next) => applyConnection(index, next)}
              onRemove={() =>
                write({
                  ...current,
                  connections: connections.filter((_, at) => at !== index)
                })
              }
            />
          )
        })}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            write({
              ...current,
              connections: [
                ...connections,
                {
                  id: freshConnectionId(connections),
                  source: 'feishu',
                  transport: 'feishu-long-connection',
                  tenant: '',
                  appId: '',
                  credentialRef: '',
                  projects: []
                }
              ]
            })
          }
        >
          {translate('auto.components.steward.steward.settings.im.add', 'Add connection')}
        </Button>
      </div>
    </section>
  )
}
