import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import { useId, useState } from 'react'
import type React from 'react'
import type {
  ImPrincipalKind,
  StewardImConnection,
  StewardImProjectBinding
} from '../../../../shared/steward-settings-types'
import { StewardImBindingRow } from './steward-im-binding'

/**
 * One IM connection (§5.3), as a person edits it. Pure props, like the GitHub block: the pane owns
 * the settings store and the identity guard; this card owns only the draft-while-typing rules.
 *
 * The transport is not a field. Every source this build can start has exactly one transport
 * (`wecom-callback` is documented as deferred in im-runtime), so it is shown as text and rewritten
 * only when the platform changes — a stored callback transport stays visible and untouched rather
 * than being silently replaced. Text fields commit on blur and a blank never reaches the profile:
 * the runtime reads the connection live, so an emptied tenant would silently kill a platform that is
 * currently connected.
 */

const DEFAULT_TRANSPORT: Record<StewardImConnection['source'], StewardImConnection['transport']> = {
  feishu: 'feishu-long-connection',
  slack: 'slack-socket-mode',
  wecom: 'wecom-long-connection',
  dingtalk: 'dingtalk-stream'
}

const SOURCE_DEFAULT_KIND: Record<StewardImConnection['source'], ImPrincipalKind> = {
  feishu: 'feishu-open-id',
  slack: 'slack-user-id',
  wecom: 'wecom-userid',
  dingtalk: 'dingtalk-staff-id'
}

const SOURCES: readonly StewardImConnection['source'][] = ['feishu', 'slack', 'wecom', 'dingtalk']

function isSource(value: string): value is StewardImConnection['source'] {
  return SOURCES.some((source) => source === value)
}

/**
 * The platform's default principal kind for a newly added sender. A hand-edited profile can carry
 * a source outside the union; such a card gets a harmless fallback kind instead of `undefined`,
 * which would serialize as an absent key and never match anything.
 */
function defaultKindOf(source: StewardImConnection['source']): ImPrincipalKind {
  const known: Partial<Record<StewardImConnection['source'], ImPrincipalKind>> = SOURCE_DEFAULT_KIND
  return known[source] ?? 'feishu-open-id'
}

function bindingIdentities(bindings: readonly StewardImProjectBinding[]): string[] {
  const seen = new Map<string, number>()
  return bindings.map((binding) => {
    const occurrence = (seen.get(binding.projectId) ?? 0) + 1
    seen.set(binding.projectId, occurrence)
    return `${binding.projectId}#${occurrence}`
  })
}

export function StewardImConnectionCard({
  connection,
  projects,
  onChange,
  onRemove
}: {
  connection: StewardImConnection
  projects: readonly { id: string; displayName: string }[]
  /** The pane's apply. `false` means refused (a duplicate identity); the draft stays on screen. */
  onChange: (next: StewardImConnection) => boolean
  onRemove: () => void
}): React.JSX.Element {
  const nameId = useId()
  const tenantId = useId()
  const appIdId = useId()
  const credentialId = useId()
  const [fieldDrafts, setFieldDrafts] = useState<
    Partial<Record<'id' | 'tenant' | 'appId' | 'credentialRef', string>>
  >({})
  // A write the pane refused (it would duplicate another connection's identity) keeps its draft and
  // says why; a silent snap-back would read as a saved edit.
  const [refused, setRefused] = useState(false)

  const fieldValue = (field: 'id' | 'tenant' | 'appId' | 'credentialRef'): string =>
    fieldDrafts[field] ?? connection[field]

  const clearFieldDraft = (field: 'id' | 'tenant' | 'appId' | 'credentialRef'): void => {
    setFieldDrafts((drafts) => {
      const next = { ...drafts }
      delete next[field]
      return next
    })
  }

  const commitField = (field: 'id' | 'tenant' | 'appId' | 'credentialRef'): void => {
    const typed = fieldValue(field).trim()
    if (typed === '' || typed === connection[field]) {
      // A blank field reverts to the stored value: the runtime reads live, so neither an accidental
      // clear nor a no-op rewrite should reach the profile.
      clearFieldDraft(field)
      setRefused(false)
      return
    }
    const applied = onChange({ ...connection, [field]: typed })
    if (applied) {
      clearFieldDraft(field)
    }
    setRefused(!applied)
  }

  const replaceBinding = (index: number, next: StewardImProjectBinding): void => {
    const applied = onChange({
      ...connection,
      projects: connection.projects.map((binding, at) => (at === index ? next : binding))
    })
    setRefused(!applied)
  }

  const bindingIds = bindingIdentities(connection.projects)

  return (
    <div className="space-y-3 rounded-md border border-border/60 p-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-0.5">
          <label htmlFor={nameId} className="text-[11px] font-medium text-foreground">
            {translate('auto.components.steward.steward.settings.im.id', 'Name')}
          </label>
          <Input
            id={nameId}
            type="text"
            className="w-36"
            aria-label={translate('auto.components.steward.steward.settings.im.id', 'Name')}
            value={fieldValue('id')}
            onChange={(event) =>
              setFieldDrafts((drafts) => ({ ...drafts, id: event.target.value }))
            }
            onBlur={() => commitField('id')}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                commitField('id')
              }
            }}
          />
        </div>
        <div className="space-y-0.5">
          <label className="text-[11px] font-medium text-foreground">
            {translate('auto.components.steward.steward.settings.im.source', 'Platform')}
          </label>
          <select
            aria-label={translate('auto.components.steward.steward.settings.im.source', 'Platform')}
            className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
            value={connection.source}
            onChange={(event) => {
              const source = event.target.value
              if (!isSource(source)) {
                return
              }
              // A platform change makes the stored transport foreign; the target platform's only
              // transport this build can start is the one to write.
              const applied = onChange({
                ...connection,
                source,
                transport: DEFAULT_TRANSPORT[source]
              })
              setRefused(!applied)
            }}
          >
            {SOURCES.map((source) => (
              <option key={source} value={source}>
                {source}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-0.5">
          <span className="text-[11px] font-medium text-foreground">
            {translate('auto.components.steward.steward.settings.im.transport', 'Transport')}
          </span>
          <p className="h-8 px-1 text-xs leading-8 text-muted-foreground">{connection.transport}</p>
        </div>
        <div className="ml-auto">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`${translate('auto.components.steward.steward.settings.im.removeConnection', 'Remove connection')}: ${connection.id}`}
            onClick={onRemove}
          >
            ×
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-0.5">
          <label htmlFor={tenantId} className="text-[11px] font-medium text-foreground">
            {translate('auto.components.steward.steward.settings.im.tenant', 'Tenant')}
          </label>
          <Input
            id={tenantId}
            type="text"
            className="w-36"
            aria-label={translate('auto.components.steward.steward.settings.im.tenant', 'Tenant')}
            value={fieldValue('tenant')}
            onChange={(event) =>
              setFieldDrafts((drafts) => ({ ...drafts, tenant: event.target.value }))
            }
            onBlur={() => commitField('tenant')}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                commitField('tenant')
              }
            }}
          />
        </div>
        <div className="space-y-0.5">
          <label htmlFor={appIdId} className="text-[11px] font-medium text-foreground">
            {translate('auto.components.steward.steward.settings.im.appId', 'Bot')}
          </label>
          <Input
            id={appIdId}
            type="text"
            className="w-36"
            aria-label={translate('auto.components.steward.steward.settings.im.appId', 'Bot')}
            value={fieldValue('appId')}
            onChange={(event) =>
              setFieldDrafts((drafts) => ({ ...drafts, appId: event.target.value }))
            }
            onBlur={() => commitField('appId')}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                commitField('appId')
              }
            }}
          />
        </div>
        <div className="space-y-0.5">
          <label htmlFor={credentialId} className="text-[11px] font-medium text-foreground">
            {translate(
              'auto.components.steward.steward.settings.im.credentialRef',
              'Credential entry'
            )}
          </label>
          <Input
            id={credentialId}
            type="text"
            className="w-36"
            aria-label={translate(
              'auto.components.steward.steward.settings.im.credentialRef',
              'Credential entry'
            )}
            value={fieldValue('credentialRef')}
            onChange={(event) =>
              setFieldDrafts((drafts) => ({ ...drafts, credentialRef: event.target.value }))
            }
            onBlur={() => commitField('credentialRef')}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                commitField('credentialRef')
              }
            }}
          />
        </div>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.steward.steward.settings.im.credentialRefHint',
          'Entry name in im-credentials.json (0600, beside the ledger); settings never hold secrets.'
        )}
      </p>
      {refused ? (
        <p className="text-[11px] text-destructive">
          {translate(
            'auto.components.steward.steward.settings.im.duplicateHint',
            'Another connection already uses this platform, tenant and bot; only the first would start.'
          )}
        </p>
      ) : null}

      <div className="space-y-2 border-t border-border/40 pt-2">
        <p className="text-xs font-medium text-foreground">
          {translate('auto.components.steward.steward.settings.im.bindings', 'Projects')}
        </p>
        {connection.projects.map((binding, index) => (
          <StewardImBindingRow
            key={bindingIds[index]}
            binding={binding}
            index={index}
            projects={projects}
            defaultKind={defaultKindOf(connection.source)}
            onChange={(next) => replaceBinding(index, next)}
            onRemove={() =>
              onChange({
                ...connection,
                projects: connection.projects.filter((_, at) => at !== index)
              })
            }
          />
        ))}
        <div className="space-y-0.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={projects.length === 0}
            onClick={() =>
              onChange({
                ...connection,
                projects: [
                  ...connection.projects,
                  { projectId: projects[0]?.id ?? '', chats: [], allowFrom: [] }
                ]
              })
            }
          >
            {translate('auto.components.steward.steward.settings.im.addBinding', 'Add project')}
          </Button>
          {projects.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              {translate(
                'auto.components.steward.steward.settings.im.noProjects',
                'Add a session from a repository first; a binding needs a project.'
              )}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  )
}
