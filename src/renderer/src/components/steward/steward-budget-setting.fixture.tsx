/**
 * Dev-only previews of the steward settings pane (`pnpm dev:fixtures`): the §9 budget block, on and
 * off, as a person meets it behind the gear button.
 */
import type { StewardBudgetSettings } from '../../../../shared/steward-settings-types'
import { defineFixture } from '../../component-fixtures/component-fixture'
import { StewardSettingsPane } from './steward-budget-setting'

const ON: StewardBudgetSettings = {
  enabled: true,
  estimatedUsdPerAttempt: 2.5,
  projectUsdCapPerDay: 5,
  globalUsdCapPerDay: 60
}

const noop = (): void => undefined

export const budgetOn = defineFixture({
  width: 640,
  render: () => (
    <StewardSettingsPane
      budget={ON}
      onBudgetChange={noop}
      github={undefined}
      projects={[]}
      onGithubChange={noop}
      im={undefined}
      onImChange={noop}
    />
  )
})

export const budgetOff = defineFixture({
  width: 640,
  render: () => (
    <StewardSettingsPane
      budget={undefined}
      onBudgetChange={noop}
      github={undefined}
      projects={[]}
      onGithubChange={noop}
      im={undefined}
      onImChange={noop}
    />
  )
})
