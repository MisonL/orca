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

/**
 * GitHub watches (§5.2), as a person configures them. Pure props on purpose, like the budget block:
 * the page owns the settings store, this block owns only the draft-while-typing rules.
 *
 * Three rules a write must never break. A watch row reaches the profile only once its repository
 * parses — the poller treats an unparsable repo as a config problem and writes a card about it, so a
 * half-typed draft must stay local. `ci` is stored only when it is off: absent means "count
 * default-branch failures", and writing the default out would freeze a choice nobody made. And two
 * rows never name the same repository for the same project — `planWatches` dedupes by repository and
 * gives its events to the first row, so a duplicate could only be config the runtime ignores.
 *
 * Drafts live beside the profile keyed by what the row stores, not by row position: our own writes
 * replace the profile object (the budget slider and every other settings write do too), and a
 * position-keyed draft would re-label a different row's typing after an unrelated change. Nothing
 * is copied from props in an effect; a derived value cannot go stale.
 */

const DEFAULT_POLL_MINUTES = 5

/** Only the keys this block owns, with `ci` present only when it is off. */
function strippedWatch(watch: StewardGithubWatch): StewardGithubWatch {
  const next: StewardGithubWatch = { projectId: watch.projectId, repo: watch.repo }
  if (watch.ci === false) {
    next.ci = false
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
  // Repository drafts, keyed by the repository the row stores. A row whose stored value changes
  // simply stops finding its draft; there is nothing to reset and nothing to sync.
  const [repoDrafts, setRepoDrafts] = useState<Record<string, string>>({})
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

  const patchWatch = (index: number, patch: Partial<StewardGithubWatch>): void => {
    write({
      ...current,
      watches: watches.map((watch, at) => (at === index ? { ...watch, ...patch } : watch))
    })
  }

  /** Would `trimmed` make row `index` a duplicate of another row? The runtime can only ignore it. */
  const duplicatesAnotherRow = (index: number, projectId: string, trimmed: string): boolean =>
    watches.some(
      (other, at) => at !== index && other.projectId === projectId && other.repo === trimmed
    )

  const commitRepo = (index: number): void => {
    const watch = watches[index]
    if (watch === undefined) {
      return
    }
    const shown = repoDrafts[watch.repo] ?? watch.repo
    const trimmed = shown.trim()
    if (parseGithubRepoRef(shown) === null) {
      // The draft stays on screen with the inline warning; nothing unparsable is written.
      setRepoDrafts((drafts) => ({ ...drafts, [watch.repo]: shown }))
      return
    }
    if (duplicatesAnotherRow(index, watch.projectId, trimmed)) {
      // The typed value stays visible for the person to correct; a duplicate is never written.
      setRepoDrafts((drafts) => ({ ...drafts, [watch.repo]: shown }))
      return
    }
    patchWatch(index, { repo: trimmed })
    setRepoDrafts((drafts) => {
      const next = { ...drafts }
      delete next[watch.repo]
      return next
    })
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
              const shown = repoDrafts[watch.repo] ?? watch.repo
              const projectKnown = projects.some((project) => project.id === watch.projectId)
              const identity = watchIdentity(watch)
              const occurrence = (seenIdentities.get(identity) ?? 0) + 1
              seenIdentities.set(identity, occurrence)
              return (
                <div
                  key={occurrence === 1 ? identity : `${identity}#${occurrence}`}
                  className="space-y-1"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      type="text"
                      className="w-56"
                      aria-label={`${translate('auto.components.steward.steward.settings.github.repo', 'Repository')} ${index + 1}`}
                      value={shown}
                      placeholder={translate(
                        'auto.components.steward.steward.settings.github.repoPlaceholder',
                        'owner/repo or host/owner/repo'
                      )}
                      onChange={(event) =>
                        setRepoDrafts((drafts) => ({
                          ...drafts,
                          [watch.repo]: event.target.value
                        }))
                      }
                      onBlur={() => commitRepo(index)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          commitRepo(index)
                        }
                      }}
                    />
                    <select
                      aria-label={translate(
                        'auto.components.steward.steward.composer.projectLabel',
                        'Project'
                      )}
                      className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
                      value={watch.projectId}
                      onChange={(event) => patchWatch(index, { projectId: event.target.value })}
                    >
                      {projects.map((project) => (
                        <option key={project.id} value={project.id}>
                          {project.displayName}
                        </option>
                      ))}
                      {projectKnown ? null : (
                        // A stored project the ledger no longer holds stays visible and selected;
                        // silently rewriting it would hide the person's own config from them.
                        <option value={watch.projectId}>{watch.projectId}</option>
                      )}
                    </select>
                    <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Checkbox
                        checked={watch.ci !== false}
                        onCheckedChange={(value) =>
                          patchWatch(index, value === true ? { ci: undefined } : { ci: false })
                        }
                      />
                      {translate(
                        'auto.components.steward.steward.settings.github.ci',
                        'Count default-branch failures'
                      )}
                    </label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`${translate('auto.components.steward.steward.settings.github.remove', 'Remove watch')}: ${watch.repo}`}
                      onClick={() =>
                        write({
                          ...current,
                          watches: watches.filter((_, at) => at !== index)
                        })
                      }
                    >
                      ×
                    </Button>
                  </div>
                  {parseGithubRepoRef(shown) === null ? (
                    <p className="text-[11px] text-destructive">
                      {translate(
                        'auto.components.steward.steward.settings.github.repoInvalid',
                        'Write the repository as owner/repo or host/owner/repo.'
                      )}
                    </p>
                  ) : null}
                </div>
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
