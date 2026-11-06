import { useId, useState } from 'react'
import type React from 'react'
import type { StewardPermissionLevel } from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'
import { permissionLevelHint, permissionLevelLabel } from './steward-ledger-model'

const LEVELS: readonly StewardPermissionLevel[] = ['restricted', 'standard', 'full']

export function StewardPermissionSelect({
  projectId,
  level,
  onChanged
}: {
  projectId: string
  level: StewardPermissionLevel
  /** The ledger write landed; re-read it so the pane shows the recorded level. */
  onChanged: () => void
}): React.JSX.Element {
  const selectId = useId()
  const noteId = useId()
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const hint = permissionLevelHint(level)

  async function change(next: StewardPermissionLevel): Promise<void> {
    if (next === level || saving) {
      return
    }
    setSaving(true)
    setSaveFailed(false)
    let written = false
    try {
      const result = await window.api.steward.setProjectPermission({ projectId, level: next })
      written = !('error' in result)
    } catch {
      written = false
    }
    setSaving(false)
    if (!written) {
      setSaveFailed(true)
      return
    }
    onChanged()
  }

  return (
    <section className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={selectId} className="text-xs font-medium text-muted-foreground">
          {translate('auto.components.steward.StewardPermissionSelect.label', 'Permission level')}
        </label>
        <select
          id={selectId}
          value={level}
          disabled={saving}
          aria-describedby={noteId}
          onChange={(event) => {
            void change(event.target.value as StewardPermissionLevel)
          }}
          className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground disabled:opacity-50"
        >
          {LEVELS.map((option) => (
            <option key={option} value={option}>
              {permissionLevelLabel(option)}
            </option>
          ))}
        </select>
      </div>
      {hint === null ? null : <p className="text-xs text-amber-600 dark:text-amber-500">{hint}</p>}
      <p id={noteId} className="max-w-prose text-xs leading-5 text-muted-foreground">
        {translate(
          'auto.components.steward.StewardPermissionSelect.recordOnly',
          'This setting does not change any launch permission today; it is a record only. Real enforcement lands in v1.1 (restricted) and M3 (dispatch).'
        )}
      </p>
      {saveFailed ? (
        <p className="text-xs text-destructive">
          {translate(
            'auto.components.steward.StewardPermissionSelect.saveFailed',
            'The permission level could not be saved.'
          )}
        </p>
      ) : null}
    </section>
  )
}
