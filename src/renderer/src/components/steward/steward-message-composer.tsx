import { useId, useState } from 'react'
import type React from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { translate } from '@/i18n/i18n'
import type { StewardProjectView } from '../../../../shared/steward-view-types'
import { answerFailureMessage, type StewardViewErrorCode } from './steward-decisions-answer-copy'
import { projectDisplayName } from './steward-ledger-model'

/**
 * 交给管家: the one way a person starts work by hand (design §2.1, §6).
 *
 * It sends the words and nothing else — no optimistic row, no reading of the router's judgement. The
 * reply is only "the steward will judge it"; what came of it shows up as a card (or as a decision in
 * the briefing log) once the router has actually judged, which is the only claim this may make.
 *
 * The draft and the chosen project live in the page, not here: the composer is rendered at the top of
 * two tabs, and switching tabs must not throw away what the person was typing.
 */
export function StewardMessageComposer({
  projects,
  draft,
  projectId,
  onDraftChange,
  onProjectChange
}: {
  projects: readonly StewardProjectView[]
  draft: string
  projectId: string | null
  onDraftChange: (text: string) => void
  onProjectChange: (projectId: string | null) => void
}): React.JSX.Element {
  const fieldId = useId()
  const selectId = useId()
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<StewardViewErrorCode | null>(null)
  const [sent, setSent] = useState(false)
  // One project is no choice at all; a project named by the page wins when the list still holds it.
  const selected =
    projectId !== null && projects.some((project) => project.id === projectId)
      ? projectId
      : projects.length === 1
        ? projects[0].id
        : null
  const hasProjects = projects.length > 0
  const canSend = hasProjects && selected !== null && draft.trim().length > 0 && !sending

  async function send(): Promise<void> {
    if (!canSend || selected === null) {
      return
    }
    setSending(true)
    setFailure(null)
    setSent(false)
    let code: StewardViewErrorCode | null = null
    try {
      const result = await window.api.steward.submitMessage({ projectId: selected, text: draft })
      code = 'error' in result ? result.error.code : null
    } catch {
      // A rejected IPC call carries no code; the read-failed analogue is the honest generic.
      code = 'steward_read_failed'
    }
    setSending(false)
    if (code !== null) {
      // A refused message keeps the words: retyping them to learn they were refused is worse.
      setFailure(code)
      return
    }
    onDraftChange('')
    setSent(true)
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): void {
    // Enter sends, Shift+Enter starts a new line — the two-keys-one-field convention of a chat box.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) {
      return
    }
    event.preventDefault()
    void send()
  }

  return (
    <form
      aria-label={translate(
        'auto.components.steward.steward.composer.label',
        'Hand the steward a message'
      )}
      className="flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      <label htmlFor={fieldId} className="text-xs font-medium text-muted-foreground">
        {translate('auto.components.steward.steward.composer.heading', 'Tell the steward')}
      </label>
      {hasProjects ? null : (
        <p data-steward-composer-empty="true" className="text-xs text-muted-foreground">
          {translate(
            'auto.components.steward.steward.composer.noProjects',
            'There is no project yet.'
          )}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={selectId} className="text-xs text-muted-foreground">
          {translate('auto.components.steward.steward.composer.projectLabel', 'Project')}
        </label>
        <select
          id={selectId}
          value={selected ?? ''}
          disabled={!hasProjects || sending}
          onChange={(event) =>
            onProjectChange(event.target.value === '' ? null : event.target.value)
          }
          className="h-7 rounded-sm border border-border bg-transparent px-2 text-xs text-foreground disabled:opacity-50"
        >
          {hasProjects ? null : <option value="">—</option>}
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {projectDisplayName(project.worktreeId)}
            </option>
          ))}
        </select>
        {hasProjects && selected === null ? (
          <p data-steward-composer-choose="true" className="text-xs text-muted-foreground">
            {translate(
              'auto.components.steward.steward.composer.chooseProject',
              'Choose a project first.'
            )}
          </p>
        ) : null}
      </div>
      <Textarea
        id={fieldId}
        value={draft}
        rows={3}
        disabled={!hasProjects || sending}
        placeholder={translate(
          'auto.components.steward.steward.composer.placeholder',
          'What should the steward take on?'
        )}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="secondary" size="xs" disabled={!canSend}>
          {translate('auto.components.steward.steward.composer.send', 'Hand it over')}
        </Button>
        {sent ? (
          <p role="status" className="text-xs text-muted-foreground">
            {translate(
              'auto.components.steward.steward.composer.sent',
              'Handed over; the steward will judge it, and its answer appears as a card.'
            )}
          </p>
        ) : null}
        {failure === null ? null : (
          <p role="alert" className="text-xs text-destructive">
            {answerFailureMessage(failure)}
          </p>
        )}
      </div>
    </form>
  )
}
