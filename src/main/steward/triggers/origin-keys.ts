/**
 * External events' identities (M4 §5.1): two keys, for two different questions.
 *
 * - `externalId` names **one event** and is unique in the ledger: the same event delivered twice —
 *   a reconnect replay, two pollers, a webhook retried — is recorded once.
 * - `originKey` names **one object** — an issue, an IM thread, a schedule — and is what "is a task
 *   already working on this?" asks. Two events for one object merge into one in-flight task instead
 *   of starting a second worker on the same thing.
 *
 * Both keys carry the identity of the platform, not just of the thing on it: `github.com/acme/app`
 * and an enterprise GitHub's `github.example.com/acme/app` are different repositories, and a chat
 * named `general` exists in every tenant. A key missing that segment merges two tenants' work.
 */

/** One GitHub event: the host is part of the repository's identity, not decoration. */
export type GithubOrigin = {
  host: string
  /** `owner/repo`, as the platform spells it. */
  repo: string
  kind: 'issue' | 'comment' | 'run' | 'review'
  number: number | string
}

/** One IM message: tenant and app decide which chat a name refers to. */
export type ImOrigin = {
  tenant: string
  appId: string
  source: 'feishu' | 'slack' | 'wecom' | 'dingtalk'
  chat: string
  /** The conversation thread (or a day, for a chat with no threads). */
  thread: string
}

/**
 * The object a GitHub event is about: `gh:<host>:<repo>:<kind>:<number>`. A CI run is about the
 * branch it ran on, so its `number` is the branch name — two failures of one branch are one object,
 * which is what a person means by "the build keeps failing".
 */
export function githubOriginKey(origin: GithubOrigin): string {
  return ['gh', origin.host, origin.repo, origin.kind, String(origin.number)]
    .map(segmentOf)
    .join(':')
}

/**
 * The event: the object plus what makes this delivery distinct — an issue's `updated_at`, a
 * comment's id, a run's attempt. A repeat of the same delivery keeps the same id and is dropped.
 */
export function githubExternalId(origin: GithubOrigin, distinct: string): string {
  return `${githubOriginKey(origin)}:${segmentOf(distinct)}`
}

/** The object an IM message belongs to: `im:<tenant>:<appId>:<source>:<chat>:<thread>`. */
export function imOriginKey(origin: ImOrigin): string {
  return ['im', origin.tenant, origin.appId, origin.source, origin.chat, origin.thread]
    .map(segmentOf)
    .join(':')
}

/** The message itself: the object plus the platform's message id (a replay keeps both). */
export function imExternalId(origin: ImOrigin, messageId: string): string {
  return `${imOriginKey(origin)}:${segmentOf(messageId)}`
}

/**
 * Whether a trigger id names an IM message — the one origin whose answers are written back to the
 * conversation. The `im:` prefix is the key scheme above; both the write-back entry and the
 * decision lookup read the question here so the two can never drift apart.
 */
export function isImTriggerId(triggerId: string): boolean {
  return triggerId.startsWith('im:')
}

/** One schedule's own identity: the schedule is the object, and its runs are its occurrences. */
export function scheduleOriginKey(scheduleId: string): string {
  return `sched:${segmentOf(scheduleId)}`
}

/** One occurrence of a schedule: `sched:<id>:<occurrence>`. */
export function scheduleExternalId(scheduleId: string, occurrence: number | string): string {
  return `${scheduleOriginKey(scheduleId)}:${segmentOf(String(occurrence))}`
}

/**
 * One key segment. The separator is the key's own delimiter, so a value containing it would split
 * the key into more fields than it has — `owner/repo` with a stray `:` would make `gh:a:b:c:d` read
 * as a five-part key. Such a value is escaped (`%3A`) rather than rejected: platforms do allow it,
 * and silently merging two objects is worse than an ugly key.
 */
function segmentOf(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') {
    // An empty segment would make `gh:h::issue:1` — two different objects share one key. The
    // placeholder is itself escaped, so a field that really is `~` cannot land on it.
    return '%7E'
  }
  return trimmed.replaceAll('%', '%25').replaceAll(':', '%3A')
}
