import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import { useState } from 'react'
import type React from 'react'
import type {
  ImPrincipalKind,
  StewardImProjectBinding
} from '../../../../shared/steward-settings-types'

/**
 * One project binding inside an IM connection card (§5.3). The binding resolves per chat — the
 * runtime takes the first binding whose `chats` holds the conversation — so two bindings for the
 * same project are legitimate and are never collapsed here.
 *
 * `chats` is the one field where empty is meaningful (the binding stays, no conversation is
 * accepted). Sender values compare as exact kind + value pairs, so an empty value could never match
 * and is reverted instead of stored; drafts are keyed by what the row stores, never by position.
 */

const PRINCIPAL_KINDS: ImPrincipalKind[] = [
  'feishu-open-id',
  'slack-user-id',
  'wecom-userid',
  'dingtalk-staff-id',
  'dingtalk-sender-id'
]

function isPrincipalKind(value: string): value is ImPrincipalKind {
  return PRINCIPAL_KINDS.some((kind) => kind === value)
}

function senderIdentities(binding: StewardImProjectBinding): string[] {
  const seen = new Map<string, number>()
  return binding.allowFrom.map((sender) => {
    const base = `${sender.kind}|${sender.value}`
    const occurrence = (seen.get(base) ?? 0) + 1
    seen.set(base, occurrence)
    return `${base}#${occurrence}`
  })
}

export function StewardImBindingRow({
  binding,
  index,
  projects,
  defaultKind,
  onChange,
  onRemove
}: {
  binding: StewardImProjectBinding
  /** The binding's 1-based position in the person-facing aria labels. */
  index: number
  projects: readonly { id: string; displayName: string }[]
  /** The connection's platform default for a newly added sender. */
  defaultKind: ImPrincipalKind
  onChange: (next: StewardImProjectBinding) => void
  onRemove: () => void
}): React.JSX.Element {
  // The row is keyed by its stored identity in the parent, so one draft each is enough; a project
  // change remounts the row and the draft dies with it.
  const [chatsDraft, setChatsDraft] = useState<string | null>(null)
  const [senderDrafts, setSenderDrafts] = useState<Record<string, string>>({})

  const commitChats = (): void => {
    const typed = chatsDraft ?? binding.chats.join(', ')
    setChatsDraft(null)
    const next = typed
      .split(',')
      .map((chat) => chat.trim())
      .filter((chat) => chat !== '')
    const unchanged =
      next.length === binding.chats.length && next.every((chat, at) => chat === binding.chats[at])
    if (unchanged) {
      return
    }
    onChange({ ...binding, chats: next })
  }

  const commitSenderValue = (senderIndex: number, identity: string): void => {
    const sender = binding.allowFrom[senderIndex]
    if (sender === undefined) {
      return
    }
    const typed = (senderDrafts[identity] ?? sender.value).trim()
    if (typed === '' || typed === sender.value) {
      setSenderDrafts((drafts) => {
        const copy = { ...drafts }
        delete copy[identity]
        return copy
      })
      return
    }
    onChange({
      ...binding,
      allowFrom: binding.allowFrom.map((current, at) =>
        at === senderIndex ? { ...current, value: typed } : current
      )
    })
    setSenderDrafts((drafts) => {
      const copy = { ...drafts }
      delete copy[identity]
      return copy
    })
  }

  const senderIds = senderIdentities(binding)

  return (
    <div className="space-y-1 rounded border border-border/40 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label={translate('auto.components.steward.steward.settings.im.project', 'Project')}
          className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
          value={binding.projectId}
          onChange={(event) => onChange({ ...binding, projectId: event.target.value })}
        >
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.displayName}
            </option>
          ))}
          {projects.some((project) => project.id === binding.projectId) ? null : (
            <option value={binding.projectId}>{binding.projectId}</option>
          )}
        </select>
        <Input
          type="text"
          className="w-64"
          aria-label={`${translate('auto.components.steward.steward.settings.im.chats', 'Chats')} ${index + 1}`}
          value={chatsDraft ?? binding.chats.join(', ')}
          placeholder={translate(
            'auto.components.steward.steward.settings.im.chatsPlaceholder',
            'Exact conversation ids, comma separated'
          )}
          onChange={(event) => setChatsDraft(event.target.value)}
          onBlur={commitChats}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commitChats()
            }
          }}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`${translate('auto.components.steward.steward.settings.im.removeBinding', 'Remove project binding')}: ${binding.projectId}`}
          onClick={onRemove}
        >
          ×
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {translate(
          'auto.components.steward.steward.settings.im.chatsHint',
          'Empty accepts no chat.'
        )}
      </p>
      <div className="space-y-1">
        <p className="text-[11px] font-medium text-muted-foreground">
          {translate('auto.components.steward.steward.settings.im.allowFrom', 'Allowed senders')}
        </p>
        {binding.allowFrom.map((sender, senderIndex) => {
          const senderId = senderIds[senderIndex] ?? ''
          return (
            <div key={senderId} className="flex flex-wrap items-center gap-2">
              <select
                aria-label={`${translate(
                  'auto.components.steward.steward.settings.im.senderKind',
                  'Sender kind'
                )} ${senderIndex + 1}`}
                className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
                value={sender.kind}
                onChange={(event) => {
                  const kind = event.target.value
                  if (!isPrincipalKind(kind)) {
                    return
                  }
                  onChange({
                    ...binding,
                    allowFrom: binding.allowFrom.map((current, at) =>
                      at === senderIndex ? { ...current, kind } : current
                    )
                  })
                }}
              >
                {PRINCIPAL_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </select>
              <Input
                type="text"
                className="w-48"
                aria-label={`${translate(
                  'auto.components.steward.steward.settings.im.senderValue',
                  'Sender id'
                )} ${senderIndex + 1}`}
                value={senderDrafts[senderId] ?? sender.value}
                onChange={(event) =>
                  setSenderDrafts((drafts) => ({
                    ...drafts,
                    [senderId]: event.target.value
                  }))
                }
                onBlur={() => commitSenderValue(senderIndex, senderId)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    commitSenderValue(senderIndex, senderId)
                  }
                }}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`${translate('auto.components.steward.steward.settings.im.removeSender', 'Remove sender')}: ${sender.value}`}
                onClick={() =>
                  onChange({
                    ...binding,
                    allowFrom: binding.allowFrom.filter((_, at) => at !== senderIndex)
                  })
                }
              >
                ×
              </Button>
            </div>
          )
        })}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            onChange({
              ...binding,
              allowFrom: [...binding.allowFrom, { kind: defaultKind, value: '' }]
            })
          }
        >
          {translate('auto.components.steward.steward.settings.im.addSender', 'Add sender')}
        </Button>
      </div>
    </div>
  )
}
