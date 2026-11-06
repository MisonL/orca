import type React from 'react'
import { translate } from '@/i18n/i18n'

/** Placeholder shell; the full briefing/ledger/decisions surface arrives with the Steward view task. */
export default function StewardPage(): React.JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <h1 className="px-6 py-4 text-lg font-semibold tracking-tight">
        {translate('auto.components.steward.StewardPage.heading', 'Steward')}
      </h1>
    </div>
  )
}
