/**
 * What `gh` says, read defensively (M4 §5.2). The poller hands this file the CLI's stdout; this file
 * turns the three queries' answers into events and never throws on a shape it did not expect — an
 * unreadable answer is no events, and the caller decides whether that should be logged.
 *
 * Two rules the keys follow (§5.1): an assigned issue and a mention of the same issue are **one
 * object with one delivery identity** when the platform's `updated_at` agrees, so the two polls
 * dedupe against each other; and a CI run is an event about its **branch**, distinct by run attempt.
 */
import { githubExternalId, githubOriginKey, type GithubOrigin } from './origin-keys'
import type { GithubEventInput } from './trigger-model'

/** `gh`'s `[host/]owner/repo` reference, with the host kept because it is part of the repository's identity. */
export type GithubRepoRef = { host: string; ownerRepo: string }

/**
 * One event as the parsers produce it: the trigger engine's input plus the two derived keys, so the
 * caller never recomputes an identity from parts that could disagree.
 */
export type GithubPolledEvent = GithubEventInput & {
  originKey: string
  externalId: string
  summary: string
}

export function parseGithubRepoRef(value: string): GithubRepoRef | null {
  const parts = value
    .trim()
    .split('/')
    .map((part) => part.trim())
  if (parts.some((part) => part === '')) {
    return null
  }
  if (parts.length === 2) {
    return { host: 'github.com', ownerRepo: parts.join('/') }
  }
  if (parts.length === 3) {
    return { host: parts[0] as string, ownerRepo: parts.slice(1).join('/') }
  }
  return null
}

/**
 * One list of issues (assigned to the account, or mentioning it) as events. `via` changes only the
 * sentence a person reads; the identity is the issue's own, which is what lets the two lists dedupe.
 */
export function issueEventsFrom(
  json: string,
  repo: GithubRepoRef,
  via: 'assigned' | 'mention'
): GithubPolledEvent[] {
  return rowsOf(json).flatMap((row) => {
    const number = row.number
    const title = row.title
    const updatedAt = row.updatedAt
    if (typeof number !== 'number' || typeof title !== 'string' || typeof updatedAt !== 'string') {
      return []
    }
    const origin: GithubOrigin = { host: repo.host, repo: repo.ownerRepo, kind: 'issue', number }
    return [
      {
        origin,
        distinct: updatedAt,
        title,
        body: title,
        originKey: githubOriginKey(origin),
        externalId: githubExternalId(origin, updatedAt),
        summary:
          via === 'assigned'
            ? `GitHub issue ${repo.ownerRepo}#${String(number)}（指派给你）：${title}`
            : `GitHub 提到了你：${repo.ownerRepo}#${String(number)} ${title}`
      }
    ]
  })
}

/**
 * One list of failed runs as events about the branch they ran on. The attempt number is the run's
 * own delivery identity: a re-run is a new failing attempt and may dispatch again, while a re-poll of
 * the same attempt is the same delivery and is dropped.
 */
export function runEventsFrom(
  json: string,
  repo: GithubRepoRef,
  branch: string
): GithubPolledEvent[] {
  return rowsOf(json).flatMap((row) => {
    const runId = row.databaseId
    if (typeof runId !== 'number') {
      return []
    }
    const attempt = typeof row.attempt === 'number' ? row.attempt : undefined
    const distinct = attempt === undefined ? String(runId) : `${String(runId)}:${String(attempt)}`
    const workflow =
      typeof row.workflowName === 'string' && row.workflowName !== ''
        ? row.workflowName
        : 'workflow'
    const title = typeof row.displayTitle === 'string' ? row.displayTitle : ''
    const origin: GithubOrigin = {
      host: repo.host,
      repo: repo.ownerRepo,
      kind: 'run',
      number: branch
    }
    return [
      {
        origin,
        distinct,
        title,
        body: title,
        originKey: githubOriginKey(origin),
        externalId: githubExternalId(origin, distinct),
        summary: `GitHub CI 失败：${repo.ownerRepo} 分支 ${branch} 的 ${workflow}${
          title === '' ? '' : `（${title}）`
        }`
      }
    ]
  })
}

/** The array of objects inside `gh`'s JSON, or nothing: a shape the CLI never promised is not an error. */
function rowsOf(json: string): Record<string, unknown>[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) {
    return []
  }
  return parsed.filter(
    (row): row is Record<string, unknown> => typeof row === 'object' && row !== null
  )
}
