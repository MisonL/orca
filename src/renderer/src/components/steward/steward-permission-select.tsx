import { useId, useState } from 'react'
import type React from 'react'
import type { StewardPermissionLevel } from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'
import { permissionLevelHint, permissionLevelLabel } from './steward-ledger-model'
import type { StewardViewErrorCode } from './steward-view-types'

const LEVELS: readonly StewardPermissionLevel[] = ['restricted', 'standard', 'full']

/** Per-code copy, same as the read-side banner: "not running" and "no such project" need different fixes. */
function saveFailureMessage(code: StewardViewErrorCode): string {
  if (code === 'steward_ledger_unavailable') {
    return translate(
      'auto.components.steward.StewardPermissionSelect.saveUnavailable',
      'The ledger is not open on this machine, so the level was not saved.'
    )
  }
  if (code === 'steward_project_not_found') {
    return translate(
      'auto.components.steward.StewardPermissionSelect.saveProjectMissing',
      'The ledger no longer knows this project, so the level was not saved.'
    )
  }
  return translate(
    'auto.components.steward.StewardPermissionSelect.saveFailed',
    'The permission level could not be saved.'
  )
}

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
  const [saveError, setSaveError] = useState<StewardViewErrorCode | null>(null)
  const hint = permissionLevelHint(level)

  async function change(next: StewardPermissionLevel): Promise<void> {
    if (next === level || saving) {
      return
    }
    setSaving(true)
    setSaveError(null)
    let code: StewardViewErrorCode | null = null
    try {
      const result = await window.api.steward.setProjectPermission({ projectId, level: next })
      code = 'error' in result ? result.error.code : null
    } catch {
      // A rejected IPC call carries no code; the read-failed analogue is the honest generic.
      code = 'steward_read_failed'
    }
    setSaving(false)
    if (code !== null) {
      setSaveError(code)
      return
    }
    onChanged()
  }

  return (
    <section className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={selectId} className="text-xs font-medium text-muted-foreground">
          {/* R11B-5: the project's own level, named apart from each run's real permission. */}
          {translate('auto.components.steward.StewardPermissionSelect.label', 'Project permission')}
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
      {hint === null ? null : <p className="text-xs text-status-warning-text">{hint}</p>}
      <p id={noteId} className="max-w-prose text-xs leading-5 text-muted-foreground">
        {translate(
          'auto.components.steward.StewardPermissionSelect.recordOnly',
          'This setting does not change any launch permission today; it is a record only. Real enforcement lands in v1.1 (restricted) and M3 (dispatch).'
        )}
      </p>
      {saveError === null ? null : (
        <p className="text-xs text-destructive">{saveFailureMessage(saveError)}</p>
      )}
    </section>
  )
}
