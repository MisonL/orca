/**
 * Which steward the page is showing (M4 §6.4): this machine's own, or the one that runs on a paired
 * environment. It is a plain select rather than a settings toggle because it changes only what the
 * page reads, never which instance dispatches — each instance keeps judging its own projects.
 */
import type React from 'react'
import { translate } from '@/i18n/i18n'

export type StewardSourceOption = { id: string; name: string }

export type StewardSourcePickerProps = {
  options: readonly StewardSourceOption[]
  /** `null` is this machine's steward. */
  value: string | null
  onChange: (next: string | null) => void
}

export function StewardSourcePicker({
  options,
  value,
  onChange
}: StewardSourcePickerProps): React.JSX.Element | null {
  if (options.length === 0) {
    return null
  }
  return (
    <label className="flex items-center gap-1 text-xs text-muted-foreground">
      {translate('auto.components.steward.StewardPage.sourceLabel', 'Showing')}
      <select
        data-steward-source=""
        className="rounded border border-border bg-transparent px-1 py-0.5 text-xs"
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
      >
        <option value="">
          {translate('auto.components.steward.StewardPage.sourceLocal', 'This machine')}
        </option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    </label>
  )
}
