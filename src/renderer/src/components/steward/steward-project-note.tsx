import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import { useId, useState } from 'react'
import type React from 'react'
import type { StewardViewErrorCode } from './steward-view-types'

/** Per-code copy, like the permission select: "not running" and "no such project" need different fixes. */
function noteFailureMessage(code: StewardViewErrorCode): string {
  if (code === 'steward_ledger_unavailable') {
    return translate(
      'auto.components.steward.steward.project.detail.noteUnavailable',
      'The ledger is not open on this machine, so the note was not recorded.'
    )
  }
  if (code === 'steward_project_not_found') {
    return translate(
      'auto.components.steward.steward.project.detail.noteProjectMissing',
      'The ledger no longer knows this project, so the note was not recorded.'
    )
  }
  if (code === 'steward_invalid_input') {
    return translate(
      'auto.components.steward.steward.project.detail.noteInvalid',
      'The note was empty, so nothing was recorded.'
    )
  }
  return translate(
    'auto.components.steward.steward.project.detail.noteFailed',
    'The note could not be recorded.'
  )
}

/**
 * 给项目留一句话 (§7.5): one line, written into the project's own events as a note.
 *
 * The text leaves this component **exactly as typed** — main validates `trim()` but stores verbatim,
 * so trimming here would quietly rewrite what the person said. A refused write keeps the words in
 * the field: retyping a note to learn it was refused is worse than the refusal.
 */
export function StewardProjectNote({
  projectId,
  onChanged
}: {
  projectId: string
  onChanged: () => void
}): React.JSX.Element {
  const fieldId = useId()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState<StewardViewErrorCode | null>(null)
  const canSend = text.trim().length > 0 && !sending

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    // A blank note would be an event that says nothing, so it never leaves the form.
    if (!canSend) {
      return
    }
    setSending(true)
    setFailure(null)
    let code: StewardViewErrorCode | null = null
    try {
      const result = await window.api.steward.addNote({ projectId, text })
      code = 'error' in result ? result.error.code : null
    } catch {
      // A rejected IPC call carries no code; the read-failed analogue is the honest generic.
      code = 'steward_read_failed'
    }
    setSending(false)
    if (code !== null) {
      setFailure(code)
      return
    }
    // Only a recorded note is cleared: the ledger is the proof it was written.
    setText('')
    onChanged()
  }

  return (
    <form className="space-y-1.5" onSubmit={(event) => void submit(event)}>
      <label htmlFor={fieldId} className="text-xs font-medium text-muted-foreground">
        {translate(
          'auto.components.steward.steward.project.detail.noteLabel',
          'Note for this project'
        )}
      </label>
      <div className="flex items-center gap-2">
        <Input
          id={fieldId}
          type="text"
          value={text}
          density="compact"
          disabled={sending}
          className="flex-1"
          placeholder={translate(
            'auto.components.steward.steward.project.detail.notePlaceholder',
            'One line for this project’s history'
          )}
          onChange={(event) => setText(event.target.value)}
        />
        <Button type="submit" variant="outline" size="xs" disabled={!canSend}>
          {translate('auto.components.steward.steward.project.detail.noteSubmit', 'Leave note')}
        </Button>
      </div>
      {failure === null ? null : (
        <p className="text-xs text-destructive">{noteFailureMessage(failure)}</p>
      )}
    </form>
  )
}
