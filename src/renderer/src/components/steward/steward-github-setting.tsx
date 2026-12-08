import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import { useId, useRef, useState } from 'react'
import type React from 'react'
import { parseGithubRepoRef } from '../../../../shared/github-repo-ref'
import type {
  StewardGithubSettings,
  StewardGithubWatch
} from '../../../../shared/steward-settings-types'
import { StewardGithubWatchRow } from './steward-github-watch-row'

/**
 * GitHub watches (§5.2), as a person configures them. Pure props on purpose, like the budget block:
 * the page owns the settings store, this block owns the switch, the interval, the add-draft, and the
 * one rule a per-row write can break — two rows never name the same repository for the same project
 * (`planWatches` dedupes by repository and gives its events to the first row, so a duplicate could
 * only be config the runtime ignores).
 *
 * `ci` is stored only when it is off: absent means "count default-branch failures", and writing the
 * default out would freeze a choice nobody made. Labels and authors are stored only when non-empty
 * for the same reason. Nothing is copied from props in an effect; a row keeps its drafts itself.
 */

const DEFAULT_POLL_MINUTES = 5

/** Only the keys this block owns, with absent-means-default keys present only when set. */
function strippedWatch(watch: StewardGithubWatch): StewardGithubWatch {
  const next: StewardGithubWatch = { projectId: watch.projectId, repo: watch.repo }
  if (watch.ci === false) {
    next.ci = false
  }
  if (Array.isArray(watch.labels) && watch.labels.length > 0) {
    next.labels = [...watch.labels]
  }
  if (Array.isArray(watch.actors) && watch.actors.length > 0) {
    next.actors = [...watch.actors]
  }
  return next
}

function stripped(settings: StewardGithubSettings): StewardGithubSettings {
  const next: StewardGithubSettings = { enabled: settings.enabled === true }
  if (settings.pollMinutes !== undefined) {
    next.pollMinutes = settings.pollMinutes
  }
  if (settings.watches !== undefined) {
    next.watches = settings.watches.map(strippedWatch)
  }
  return next
}

function intervalTextOf(minutes: number | undefined): string {
  return String(minutes ?? DEFAULT_POLL_MINUTES)
}

/** A row's identity: the pair the runtime treats as one watch. */
function watchIdentity(watch: { projectId: string; repo: string }): string {
  return `${watch.projectId}::${watch.repo}`
}

export function StewardGithubSetting({
  github,
  projects,
  onChange
}: {
  /** The profile's block, or `undefined` when nobody ever configured one (polling is off). */
  github: StewardGithubSettings | undefined
  /** The ledger's projects, as the rows' choices; an empty list cannot start a draft. */
  projects: readonly { id: string; displayName: string }[]
  /** The page's write. A promise lets this block keep unsent edits across an in-flight write. */
  onChange: (next: StewardGithubSettings) => Promise<void> | void
}): React.JSX.Element {
  const headingId = useId()
  const enabledId = useId()
  const intervalId = useId()
  const [pending, setPending] = useState<StewardGithubSettings | undefined>(undefined)
  const writeSeq = useRef(0)
  const current = pending ?? github ?? {}
  const enabled = current.enabled === true
  const watches = current.watches ?? []
  const [draftWatch, setDraftWatch] = useState<{ projectId: string; repo: string } | null>(null)
  // The interval while it is being typed; while null the field shows what the profile stores.
  const [intervalDraft, setIntervalDraft] = useState<string | null>(null)

  const write = (next: StewardGithubSettings): void => {
    const normalized = stripped(next)
    // Nothing changed (a re-typed value, a re-clicked box): a write would only rewrite the profile.
    if (JSON.stringify(normalized) === JSON.stringify(stripped(current))) {
      return
    }
    const seq = writeSeq.current + 1
    writeSeq.current = seq
    setPending(normalized)
    const settle = (): void => {
      if (seq === writeSeq.current) {
        setPending(undefined)
      }
    }
    try {
      const inFlight = onChange(normalized)
      if (inFlight !== undefined && typeof inFlight.then === 'function') {
        void inFlight.then(settle, settle)
        return
      }
    } catch {
      // A synchronous failure leaves the props as the truth; settle below restores them.
    }
    settle()
  }

  const commitInterval = (): void => {
    const typed = intervalDraft ?? intervalTextOf(current.pollMinutes)
    setIntervalDraft(null)
    const trimmed = typed.trim()
    if (trimmed === '') {
      // An empty field means "take the design's cadence", which is the absent key.
      const next = { ...current }
      delete next.pollMinutes
      write(next)
      return
    }
    const value = Number(trimmed)
    if (!Number.isInteger(value) || value < 1) {
      // A nonsense value never reaches the profile; the field snaps back to what is stored.
      return
    }
    write({ ...current, pollMinutes: value })
  }

  const applyWatch = (index: number, next: StewardGithubWatch): boolean => {
    const duplicated = watches.some(
      (other, at) => at !== index && other.projectId === next.projectId && other.repo === next.repo
    )
    if (duplicated) {
      // The runtime dedupes by repository and hands its events to the first row; a second row for
      // the same target could only be config it ignores, so it is never written.
      return false
    }
    write({
      ...current,
      watches: watches.map((watch, at) => (at === index ? next : watch))
    })
    return true
  }

  const commitDraftWatch = (): void => {
    if (draftWatch === null) {
      return
    }
    if (parseGithubRepoRef(draftWatch.repo) === null) {
      return
    }
    const trimmed = draftWatch.repo.trim()
    const duplicate = watches.some(
      (watch) => watch.projectId === draftWatch.projectId && watch.repo === trimmed
    )
    setDraftWatch(null)
    if (duplicate) {
      return
    }
    write({
      ...current,
      watches: [...watches, { projectId: draftWatch.projectId, repo: trimmed }]
    })
  }

  // Hand-written profiles can still hold duplicate pairs; the occurrence suffix keeps their keys
  // unique without hiding the rows from the person who wrote them.
  const seenIdentities = new Map<string, number>()

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <h3 id={headingId} className="text-xs font-medium text-foreground">
        {translate('auto.components.steward.steward.settings.github.title', 'GitHub watches')}
      </h3>
      <div className="flex items-start gap-2">
        <Checkbox
          id={enabledId}
          checked={enabled}
          onCheckedChange={(value) => write({ ...current, enabled: value === true })}
        />
        <div className="space-y-0.5">
          <label htmlFor={enabledId} className="text-xs font-medium text-foreground">
            {translate('auto.components.steward.steward.settings.github.enable', 'Watch GitHub')}
          </label>
          <p className="text-[11px] text-muted-foreground">
            {translate(
              'auto.components.steward.steward.settings.github.enableHint',
              'Off by default: nothing is polled. When on, each watch asks GitHub for issues assigned to you, issues that mention you, and default-branch failures.'
            )}
          </p>
        </div>
      </div>

      {enabled ? (
        <div className="space-y-3 pl-6">
          <div className="space-y-0.5">
            <label htmlFor={intervalId} className="text-xs font-medium text-foreground">
              {translate(
                'auto.components.steward.steward.settings.github.interval',
                'Poll every (minutes)'
              )}
            </label>
            <Input
              id={intervalId}
              type="number"
              className="max-w-24"
              value={intervalDraft ?? intervalTextOf(current.pollMinutes)}
              onChange={(event) => setIntervalDraft(event.target.value)}
              onBlur={commitInterval}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  commitInterval()
                }
              }}
            />
            <p className="text-[11px] text-muted-foreground">
              {translate(
                'auto.components.steward.steward.settings.github.intervalHint',
                'Default 5; never below 1. The poll shares the background budget with PR refreshes.'
              )}
            </p>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-foreground">
              {translate(
                'auto.components.steward.steward.settings.github.watches',
                'Watched repositories'
              )}
            </p>
            {watches.length === 0 && draftWatch === null ? (
              <p className="text-[11px] text-muted-foreground">
                {translate(
                  'auto.components.steward.steward.settings.github.empty',
                  'No watch yet.'
                )}
              </p>
            ) : null}
            {watches.map((watch, index) => {
              const identity = watchIdentity(watch)
              const occurrence = (seenIdentities.get(identity) ?? 0) + 1
              seenIdentities.set(identity, occurrence)
              return (
                <StewardGithubWatchRow
                  key={occurrence === 1 ? identity : `${identity}#${occurrence}`}
                  watch={watch}
                  index={index}
                  projects={projects}
                  onChange={(next) => applyWatch(index, next)}
                  onRemove={() =>
                    write({
                      ...current,
                      watches: watches.filter((_, at) => at !== index)
                    })
                  }
                />
              )
            })}
            {draftWatch === null ? null : (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="text"
                  className="w-56"
                  aria-label={translate(
                    'auto.components.steward.steward.settings.github.repo',
                    'Repository'
                  )}
                  value={draftWatch.repo}
                  placeholder={translate(
                    'auto.components.steward.steward.settings.github.repoPlaceholder',
                    'owner/repo or host/owner/repo'
                  )}
                  onChange={(event) => setDraftWatch({ ...draftWatch, repo: event.target.value })}
                  onBlur={commitDraftWatch}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      commitDraftWatch()
                    }
                  }}
                />
                <select
                  aria-label={translate(
                    'auto.components.steward.steward.composer.projectLabel',
                    'Project'
                  )}
                  className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
                  value={draftWatch.projectId}
                  onChange={(event) =>
                    setDraftWatch({ ...draftWatch, projectId: event.target.value })
                  }
                >
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.displayName}
                    </option>
                  ))}
                </select>
                {parseGithubRepoRef(draftWatch.repo) === null ? (
                  <p className="text-[11px] text-destructive">
                    {translate(
                      'auto.components.steward.steward.settings.github.repoInvalid',
                      'Write the repository as owner/repo or host/owner/repo.'
                    )}
                  </p>
                ) : null}
              </div>
            )}
            <div className="space-y-0.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={projects.length === 0 || draftWatch !== null}
                onClick={() => setDraftWatch({ projectId: projects[0]?.id ?? '', repo: '' })}
              >
                {translate('auto.components.steward.steward.settings.github.add', 'Add a watch')}
              </Button>
              {projects.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">
                  {translate(
                    'auto.components.steward.steward.settings.github.noProjects',
                    'Add a session from a repository first; a watch needs a project.'
                  )}
                </p>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}
