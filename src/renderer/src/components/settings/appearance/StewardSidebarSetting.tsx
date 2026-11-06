import type React from 'react'
import type { GlobalSettings } from '../../../../../shared/global-settings-types'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { translate } from '@/i18n/i18n'
import { getStewardButtonEntry } from './appearance-sidebar-search'

type StewardSidebarSettingProps = {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
}

/** Keeps the Steward entry's search metadata row and switch together inside the line-limited Appearance pane. */
export function StewardSidebarSetting({
  settings,
  updateSettings
}: StewardSidebarSettingProps): React.JSX.Element {
  const entry = getStewardButtonEntry()
  const title = translate(
    'auto.components.settings.AppearancePane.stewardButton',
    'Show Steward Button'
  )
  const visible = settings.showStewardButton !== false

  return (
    <SearchableSetting
      title={title}
      description={entry?.description}
      keywords={entry?.keywords ?? ['steward', 'sidebar', 'button']}
    >
      <SettingsSwitchRow
        label={title}
        checked={visible}
        onChange={() => updateSettings({ showStewardButton: !visible })}
      />
    </SearchableSetting>
  )
}
