import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { translate } from '@/i18n/i18n'
import { useState } from 'react'
import type React from 'react'
import { parseGithubRepoRef } from '../../../../shared/github-repo-ref'
import type { StewardGithubWatch } from '../../../../shared/steward-settings-types'

/**
 * One watched repository (§5.2), as a person edits it inside the GitHub block.
 *
 * The repository reaches the profile only once it parses (the poller writes a config card for an
 * unparsable one), and a rewrite the block refuses (it would duplicate another row's target) keeps
 * the draft visible. The two filter fields are comma separated and stored only when non-empty: an
 * absent key accepts everything, and writing an empty list out would freeze a restriction nobody
 * made. Labels select which issues are events (the poller drops the rest silently); authors are an
 * allow-list the admission gate records as not-authorized — both are issue rules, CI carries none.
 */

/** Comma-separated input to a clean list: trimmed, empties dropped, duplicates removed. */
function listOf(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of text.split(',')) {
    const value = part.trim()
    if (value === '' || seen.has(value)) {
      continue
    }
    seen.add(value)
    out.push(value)
  }
  return out
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, at) => value === b[at])
}

export function StewardGithubWatchRow({
  watch,
  index,
  projects,
  onChange,
  onRemove
}: {
  watch: StewardGithubWatch
  /** The row's 1-based position in the person-facing aria labels. */
  index: number
  projects: readonly { id: string; displayName: string }[]
  /** The block's apply. `false` means refused (a duplicate target); drafts stay on screen. */
  onChange: (next: StewardGithubWatch) => boolean
  onRemove: () => void
}): React.JSX.Element {
  const [repoDraft, setRepoDraft] = useState<string | null>(null)
  const [labelsDraft, setLabelsDraft] = useState<string | null>(null)
  const [actorsDraft, setActorsDraft] = useState<string | null>(null)
  // A refused rewrite (the repository is another row's) keeps the draft and says why, instead of
  // looking identical to a saved row.
  const [repoRefused, setRepoRefused] = useState(false)
  const shown = repoDraft ?? watch.repo
  const projectKnown = projects.some((project) => project.id === watch.projectId)

  const commitRepo = (): void => {
    const trimmed = shown.trim()
    if (parseGithubRepoRef(shown) === null) {
      // The draft stays on screen with the inline warning; nothing unparsable is written.
      setRepoDraft(shown)
      return
    }
    if (onChange({ ...watch, repo: trimmed })) {
      setRepoDraft(null)
      setRepoRefused(false)
    } else {
      setRepoDraft(shown)
      setRepoRefused(true)
    }
  }

  const commitFilter = (field: 'labels' | 'actors'): void => {
    const draft = field === 'labels' ? labelsDraft : actorsDraft
    const stored = watch[field] ?? []
    const parsed = listOf(draft ?? stored.join(', '))
    const clear = (): void => {
      if (field === 'labels') {
        setLabelsDraft(null)
      } else {
        setActorsDraft(null)
      }
    }
    if (sameList(parsed, stored)) {
      clear()
      return
    }
    const next: StewardGithubWatch = { projectId: watch.projectId, repo: watch.repo }
    if (watch.ci === false) {
      next.ci = false
    }
    if (field === 'labels') {
      const other = watch.actors
      if (other !== undefined) {
        next.actors = [...other]
      }
      if (parsed.length > 0) {
        next.labels = parsed
      }
    } else {
      const other = watch.labels
      if (other !== undefined) {
        next.labels = [...other]
      }
      if (parsed.length > 0) {
        next.actors = parsed
      }
    }
    if (onChange(next)) {
      clear()
    }
  }

  return (
    <div className="space-y-1">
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
          onChange={(event) => {
            setRepoDraft(event.target.value)
            setRepoRefused(false)
          }}
          onBlur={commitRepo}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commitRepo()
            }
          }}
        />
        <select
          aria-label={translate('auto.components.steward.steward.composer.projectLabel', 'Project')}
          className="h-8 rounded-md border border-input bg-transparent px-2 text-xs"
          value={watch.projectId}
          onChange={(event) => onChange({ ...watch, projectId: event.target.value })}
        >
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.displayName}
            </option>
          ))}
          {projectKnown ? null : (
            // A stored project the ledger no longer holds stays visible and selected; silently
            // rewriting it would hide the person's own config from them.
            <option value={watch.projectId}>{watch.projectId}</option>
          )}
        </select>
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Checkbox
            checked={watch.ci !== false}
            onCheckedChange={(value) =>
              onChange({ ...watch, ci: value === true ? undefined : false })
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
          onClick={onRemove}
        >
          ×
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="text"
          className="w-48"
          aria-label={`${translate('auto.components.steward.steward.settings.github.labels', 'Labels')} ${index + 1}`}
          value={labelsDraft ?? (watch.labels ?? []).join(', ')}
          placeholder={translate(
            'auto.components.steward.steward.settings.github.labelsHint',
            'Only issues carrying one of these labels; empty accepts all'
          )}
          onChange={(event) => setLabelsDraft(event.target.value)}
          onBlur={() => commitFilter('labels')}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commitFilter('labels')
            }
          }}
        />
        <Input
          type="text"
          className="w-48"
          aria-label={`${translate(
            'auto.components.steward.steward.settings.github.actors',
            'Allowed authors'
          )} ${index + 1}`}
          value={actorsDraft ?? (watch.actors ?? []).join(', ')}
          placeholder={translate(
            'auto.components.steward.steward.settings.github.actorsHint',
            'Only issues authored by these logins; empty accepts anyone'
          )}
          onChange={(event) => setActorsDraft(event.target.value)}
          onBlur={() => commitFilter('actors')}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commitFilter('actors')
            }
          }}
        />
      </div>
      {parseGithubRepoRef(shown) === null ? (
        <p className="text-[11px] text-destructive">
          {translate(
            'auto.components.steward.steward.settings.github.repoInvalid',
            'Write the repository as owner/repo or host/owner/repo.'
          )}
        </p>
      ) : null}
      {repoRefused ? (
        <p className="text-[11px] text-destructive">
          {translate(
            'auto.components.steward.steward.settings.github.duplicateHint',
            'Already watched: each repository is polled once, and it has exactly one row.'
          )}
        </p>
      ) : null}
    </div>
  )
}
