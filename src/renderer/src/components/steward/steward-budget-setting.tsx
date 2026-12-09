import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import { useEffect, useId, useRef, useState } from 'react'
import type React from 'react'
import type {
  StewardBudgetSettings,
  StewardGithubSettings,
  StewardImSettings,
  StewardLookAroundSettings
} from '../../../../shared/steward-settings-types'
import { StewardGithubSetting } from './steward-github-setting'
import { StewardImSetting } from './steward-im-setting'
import { StewardLookAroundSetting } from './steward-look-around-setting'

/**
 * 预算 (§9), as a person configures it. Pure props on purpose: the page owns the settings store,
 * this block owns only the draft-while-typing rules.
 *
 * The block's **presence** is what turns the dollar gate on (§9): absence means "no budget" and not
 * "the defaults", so the switch writes `enabled: true/false` and never invents numbers — an enabled
 * block with no numbers keeps the design's $1 / $5 / $60 figures.
 *
 * Numbers commit on blur or Enter, not on each keystroke: "2." is a half-typed "2.5", and writing
 * it mid-word would rewrite the field under the person's cursor.
 */
export function StewardBudgetSetting({
  budget,
  onChange
}: {
  /** The profile's block, or `undefined` when nobody ever configured one (the gate is off). */
  budget: StewardBudgetSettings | undefined
  /** The page's write. A promise lets this block keep unsent edits across an in-flight write. */
  onChange: (next: StewardBudgetSettings) => Promise<void> | void
}): React.JSX.Element {
  const enabledId = useId()
  const estimateId = useId()
  const projectCapId = useId()
  const globalCapId = useId()
  const projectNoCapId = useId()
  const globalNoCapId = useId()
  // What this block has written but the props have not echoed yet. The store publishes a block only
  // after `settings.set` resolves, so a second edit inside that window must build on this value —
  // building on `budget` would drop the first edit once both writes land.
  const [pending, setPending] = useState<StewardBudgetSettings | undefined>(undefined)
  const writeSeq = useRef(0)
  const current = pending ?? budget ?? {}
  const enabled = current.enabled === true
  const projectNoCap = current.projectUsdCapPerDay === null
  const globalNoCap = current.globalUsdCapPerDay === null
  const propsSignature = JSON.stringify(budget ?? {})
  const [estimateDraft, setEstimateDraft] = useState(draftOf(current.estimatedUsdPerAttempt))
  const [projectDraft, setProjectDraft] = useState(draftOf(current.projectUsdCapPerDay))
  const [globalDraft, setGlobalDraft] = useState(draftOf(current.globalUsdCapPerDay))

  useEffect(() => {
    // Only the profile may reset the drafts while nothing of ours is in flight; otherwise this would
    // fight the person's typing with a value they already replaced.
    if (pending !== undefined) {
      return
    }
    const next = JSON.parse(propsSignature) as StewardBudgetSettings
    setEstimateDraft(draftOf(next.estimatedUsdPerAttempt))
    setProjectDraft(draftOf(next.projectUsdCapPerDay))
    setGlobalDraft(draftOf(next.globalUsdCapPerDay))
  }, [pending, propsSignature])

  const write = (next: StewardBudgetSettings): void => {
    // Nothing changed (a re-typed value, a re-clicked box): a write would only rewrite
    // the profile and re-render every settings reader for no reason.
    if (JSON.stringify(next) === JSON.stringify(current)) {
      return
    }
    const seq = writeSeq.current + 1
    writeSeq.current = seq
    setPending(next)
    const settle = (): void => {
      // An older write finishing after a newer one must not drop the newer pending block.
      if (seq === writeSeq.current) {
        setPending(undefined)
      }
    }
    try {
      const inFlight = onChange(next)
      if (inFlight !== undefined && typeof inFlight.then === 'function') {
        void inFlight.then(settle, settle)
        return
      }
    } catch {
      // A synchronous failure leaves the props as the truth; settle below restores them.
    }
    settle()
  }

  const toggleEnabled = (next: boolean): void => {
    write({ ...current, enabled: next })
  }

  const commitNumber = (
    field: 'estimatedUsdPerAttempt' | 'projectUsdCapPerDay' | 'globalUsdCapPerDay',
    draft: string,
    restore: (text: string) => void
  ): void => {
    const trimmed = draft.trim()
    if (trimmed === '') {
      // An empty field means "take the design's figure", which is the absent key.
      const next = { ...current }
      delete next[field]
      write(next)
      return
    }
    const value = Number(trimmed)
    if (!Number.isFinite(value) || value < 0) {
      // A nonsense value never reaches the profile; the field snaps back to what is stored.
      restore(draftOf(current[field]))
      return
    }
    write({ ...current, [field]: value })
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2">
        <Checkbox
          id={enabledId}
          checked={enabled}
          onCheckedChange={(value) => toggleEnabled(value === true)}
        />
        <div className="space-y-0.5">
          <label htmlFor={enabledId} className="text-xs font-medium text-foreground">
            {translate(
              'auto.components.steward.steward.settings.budget.enable',
              'Enable dollar budget'
            )}
          </label>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.steward.steward.settings.budget.enableHint',
              'Off by default: nothing is capped. When on, every dispatch is booked at its estimated cost, and a day that reaches a cap refuses to start.'
            )}
          </p>
        </div>
      </div>

      {enabled ? (
        <div className="space-y-2 pl-6">
          <NumberRow
            id={estimateId}
            label={translate(
              'auto.components.steward.steward.settings.budget.estimate',
              'Estimated cost per attempt (USD)'
            )}
            hint={translate(
              'auto.components.steward.steward.settings.budget.estimateHint',
              'Booked when a dispatch starts. Default 1.'
            )}
            placeholder="1"
            value={estimateDraft}
            onChange={setEstimateDraft}
            onCommit={() => commitNumber('estimatedUsdPerAttempt', estimateDraft, setEstimateDraft)}
          />
          <NumberRow
            id={projectCapId}
            label={translate(
              'auto.components.steward.steward.settings.budget.projectCap',
              'Per-project daily cap (USD)'
            )}
            hint={translate(
              'auto.components.steward.steward.settings.budget.projectCapHint',
              'Default 5.'
            )}
            placeholder="5"
            value={projectNoCap ? '' : projectDraft}
            disabled={projectNoCap}
            onChange={setProjectDraft}
            onCommit={() => commitNumber('projectUsdCapPerDay', projectDraft, setProjectDraft)}
          />
          <NoCapRow
            id={projectNoCapId}
            label={translate(
              'auto.components.steward.steward.settings.budget.projectNoCap',
              'No per-project cap'
            )}
            checked={projectNoCap}
            onCheckedChange={(checked) => {
              // The field is emptied either way: a remembered draft would be written back on
              // the next blur, resurrecting a cap the person just removed.
              setProjectDraft('')
              write(
                checked
                  ? { ...current, projectUsdCapPerDay: null }
                  : omitCap(current, 'projectUsdCapPerDay')
              )
            }}
          />
          <NumberRow
            id={globalCapId}
            label={translate(
              'auto.components.steward.steward.settings.budget.globalCap',
              'Daily cap in total (USD)'
            )}
            hint={translate(
              'auto.components.steward.steward.settings.budget.globalCapHint',
              'Default 60.'
            )}
            placeholder="60"
            value={globalNoCap ? '' : globalDraft}
            disabled={globalNoCap}
            onChange={setGlobalDraft}
            onCommit={() => commitNumber('globalUsdCapPerDay', globalDraft, setGlobalDraft)}
          />
          <NoCapRow
            id={globalNoCapId}
            label={translate(
              'auto.components.steward.steward.settings.budget.globalNoCap',
              'No daily cap in total'
            )}
            checked={globalNoCap}
            onCheckedChange={(checked) => {
              // The field is emptied either way: a remembered draft would be written back on
              // the next blur, resurrecting a cap the person just removed.
              setGlobalDraft('')
              write(
                checked
                  ? { ...current, globalUsdCapPerDay: null }
                  : omitCap(current, 'globalUsdCapPerDay')
              )
            }}
          />
        </div>
      ) : null}
    </div>
  )
}

/** Unticking “no cap” removes the key: absent means “use the design's figure”. */
function omitCap(
  settings: StewardBudgetSettings,
  field: 'projectUsdCapPerDay' | 'globalUsdCapPerDay'
): StewardBudgetSettings {
  const next = { ...settings }
  delete next[field]
  return next
}

/** The stored value as the field shows it: absent and `null` both render as empty. */
function draftOf(value: number | null | undefined): string {
  return typeof value === 'number' ? String(value) : ''
}

function NumberRow({
  id,
  label,
  hint,
  placeholder,
  value,
  disabled = false,
  onChange,
  onCommit
}: {
  id: string
  label: string
  hint: string
  placeholder: string
  value: string
  disabled?: boolean
  onChange: (text: string) => void
  onCommit: () => void
}): React.JSX.Element {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          min={0}
          step="0.01"
          inputMode="decimal"
          density="compact"
          className="w-28"
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onCommit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              onCommit()
            }
          }}
        />
        <span className="text-[11px] text-muted-foreground">{hint}</span>
      </div>
    </div>
  )
}

function NoCapRow({
  id,
  label,
  checked,
  onCheckedChange
}: {
  id: string
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-1.5">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(value) => onCheckedChange(value === true)}
      />
      <label htmlFor={id} className="text-[11px] text-muted-foreground">
        {label}
      </label>
    </div>
  )
}
/**
 * The steward's own settings pane (§9): a place inside the view, not a fourth persisted tab — the
 * page's tab contract stays the three the design names, and settings are global rather than a
 * section of them.
 */
export function StewardSettingsPane({
  budget,
  onBudgetChange,
  github,
  projects,
  onGithubChange,
  im,
  onImChange,
  lookAround,
  onLookAroundChange,
  refreshKey,
  projectName
}: {
  budget: StewardBudgetSettings | undefined
  onBudgetChange: (next: StewardBudgetSettings) => Promise<void> | void
  github: StewardGithubSettings | undefined
  projects: readonly { id: string; displayName: string }[]
  onGithubChange: (next: StewardGithubSettings) => Promise<void> | void
  im: StewardImSettings | undefined
  onImChange: (next: StewardImSettings) => Promise<void> | void
  /** M5 §4.4's block; omitted (a composition without the feature) renders no look section. */
  lookAround?: StewardLookAroundSettings
  onLookAroundChange?: (next: StewardLookAroundSettings) => Promise<void> | void
  /** The ledger's change signal, so the look block re-reads which projects are paused. */
  refreshKey?: unknown
  projectName?: (projectId: string) => string
}): React.JSX.Element {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className="space-y-4 px-6 py-4">
      <h2 id={headingId} className="text-xs font-semibold uppercase tracking-wide">
        {translate('auto.components.steward.steward.settings.title', 'Steward settings')}
      </h2>
      <StewardBudgetSetting budget={budget} onChange={onBudgetChange} />
      {onLookAroundChange === undefined ? null : (
        <StewardLookAroundSetting
          lookAround={lookAround}
          onChange={onLookAroundChange}
          refreshKey={refreshKey}
          projectName={projectName ?? ((id) => id)}
        />
      )}
      <StewardGithubSetting github={github} projects={projects} onChange={onGithubChange} />
      <StewardImSetting im={im} projects={projects} onChange={onImChange} />
    </section>
  )
}
