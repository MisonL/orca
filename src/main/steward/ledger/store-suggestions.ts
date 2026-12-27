import { nextUpdatedAt } from './ledger-cursor'
import { SerializedLookStateWriter } from './store-look-state'
// The note cap lives in `shared` so the pane's bound and the verdict below read one number
// (§4.10, review R2-P3); re-exported for the ledger surface the CLI and tests import from.
import { SUGGESTION_NOTE_MAX } from '../../../shared/steward-look-view-types'

export { SUGGESTION_NOTE_MAX }

/**
 * The suggestions a look leaves behind (M5 §4.7, D-M5-8): each write is one `BEGIN IMMEDIATE`
 * transaction over identity, the run's open outcome, this run's budget of three, key uniqueness and
 * the 30-day dismissal window, so two writers that both saw "no duplicate" cannot both insert — the
 * unique index is the arbiter, and the in-transaction checks just name the loser's reason.
 */

/** The caps the CLI enforces on one suggestion (design §4.7). */
export const SUGGESTION_TITLE_MAX = 120
export const SUGGESTION_WHY_MAX = 500
export const SUGGESTION_ASK_MAX = 500
/** How many suggestions one look run may write. */
export const SUGGESTIONS_PER_RUN = 3
/** How long a dismissal keeps the same key closed. */
export const DISMISS_WINDOW_DAYS = 30
/** How many dismissed rows a reader lists back (the pane and the CLI): the recent reasons, not an archive. */
export const DISMISSED_LIST_LIMIT = 10
/** How long an open suggestion survives before the pass expires it. */
export const SUGGESTION_TTL_DAYS = 3

const DAY_MS = 24 * 60 * 60 * 1000

const ROW_COLUMNS =
  'id, projectId, runId, key, title, why, ask, link, status, createdAt, resolvedAt, updatedAt, resolutionNote'

/** What one write answered: the row, or why it was refused. */
export type SuggestionWriteResult =
  | { written: true; id: number }
  | {
      written: false
      reason:
        | 'not-look'
        | 'outcome-settled'
        | 'limit'
        | 'duplicate'
        | 'dismissed-window'
        | 'invalid'
    }

/** What one dismissal answered (§4.10). `not-open` is the row's state; `note-too-long` refused the
 * write before the row moved — the two must stay distinguishable, or a person cannot tell a stale
 * card from a rejected note. */
export type StewardDismissResult =
  | { dismissed: true }
  | { dismissed: false; reason: 'not-open' | 'note-too-long' }

/** One suggestion row, as the pane lists it. Dismissed rows are kept: the window reads them. */
export type SuggestionRow = {
  id: number
  projectId: string
  runId: string
  /** The normalized identity (a link's href without fragment/trailing slash, or the trimmed title). */
  key: string
  title: string
  why: string
  ask: string
  link: string | null
  status: 'open' | 'dismissed' | 'started' | 'expired'
  createdAt: number
  resolvedAt: number | null
  updatedAt: number
  /** The note a person left on dismissal; '' when none was written (a v14 dismissal, or an empty one). */
  resolutionNote: string
}

/** The suggestion surface the ledger API exposes (v14, M5). */
export type StewardSuggestionStore = {
  /**
   * Write one suggestion if every condition holds, in one transaction: the task is a look's, the run
   * has no outcome yet, this run wrote fewer than three, the key is unique for the run, and the key
   * is not inside an unexpired dismissal window.
   */
  suggestForRun(input: {
    taskId: string
    runId: string
    title: string
    why: string
    ask: string
    link: string | null
    now: number
  }): SuggestionWriteResult
  /** The open suggestions of a project, newest first. */
  listSuggestions(projectId: string): SuggestionRow[]
  /** The dismissed rows of a project, newest dismissal first, at most `limit` (M5 §4.10). */
  listDismissedSuggestions(projectId: string, limit: number): SuggestionRow[]
  /**
   * A person dismissed one, with an optional note. `false` when it was not open (or not this
   * project's); `note-too-long` refuses the whole dismissal and leaves the row open (§4.10).
   */
  dismissSuggestion(projectId: string, id: number, now: number, note: string): StewardDismissResult
  /** A person started one: the row closes and the `ask` comes back for the compose to pre-fill. */
  markSuggestionStarted(projectId: string, id: number, now: number): string | null
  /** Expire every open suggestion older than the TTL; returns how many rows moved. */
  expireSuggestions(now: number): number
}

/**
 * Secret-like text a suggestion may not carry (design §8: conservative, a false refusal is cheap,
 * a leak is not). Matched against title, why and ask before anything is written.
 */
const SECRET_LIKE: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9]{16,}\b/,
  /\b(?:api[-_ ]?key|secret|token|password|passwd|bearer)\b\s*[:=]\s*\S+/i
]

export abstract class SerializedSuggestionWriter extends SerializedLookStateWriter {
  suggestForRun(input: {
    taskId: string
    runId: string
    title: string
    why: string
    ask: string
    link: string | null
    now: number
  }): SuggestionWriteResult {
    return this.runSerializedWrite(() => {
      // Identity first: the row, not the trigger, is what says "this is a look". The reads are local
      // SQL rather than `getTask`/`getOutcome`: those live on classes above this link of the writer
      // chain, and reaching them here would turn the chain into a cycle.
      const task = this.db
        .prepare('SELECT projectId, source FROM steward_tasks WHERE id = ?')
        .get(input.taskId)
      if (task === undefined || String(task.source) !== 'look-around') {
        return { written: false, reason: 'not-look' }
      }
      const projectId = String(task.projectId)
      if (this.hasOutcome(input.runId)) {
        return { written: false, reason: 'outcome-settled' }
      }
      const fields = validatedFields(input)
      if (fields === null || fields.key === null) {
        return { written: false, reason: 'invalid' }
      }
      const used = this.db
        .prepare(
          'SELECT count(*) AS count FROM steward_suggestions WHERE projectId = ? AND runId = ?'
        )
        .get(projectId, input.runId)
      if (Number(used?.count ?? 0) >= SUGGESTIONS_PER_RUN) {
        return { written: false, reason: 'limit' }
      }
      const duplicate = this.db
        .prepare(
          'SELECT 1 AS found FROM steward_suggestions WHERE projectId = ? AND runId = ? AND key = ? LIMIT 1'
        )
        .get(projectId, input.runId, fields.key)
      if (duplicate !== undefined) {
        return { written: false, reason: 'duplicate' }
      }
      const dismissed = this.db
        .prepare(
          "SELECT 1 AS found FROM steward_suggestions WHERE projectId = ? AND key = ? AND status = 'dismissed' AND resolvedAt > ? LIMIT 1"
        )
        .get(projectId, fields.key, input.now - DISMISS_WINDOW_DAYS * DAY_MS)
      if (dismissed !== undefined) {
        return { written: false, reason: 'dismissed-window' }
      }
      const inserted = this.db
        .prepare(
          `INSERT INTO steward_suggestions (${ROW_COLUMNS}) VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, ?, '')`
        )
        .run(
          projectId,
          input.runId,
          fields.key,
          fields.title,
          fields.why,
          fields.ask,
          fields.link,
          input.now,
          nextUpdatedAt(this.db)
        )
      return { written: true, id: Number(inserted.lastInsertRowid) }
    })
  }

  listSuggestions(projectId: string): SuggestionRow[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT ${ROW_COLUMNS} FROM steward_suggestions
          WHERE projectId = ? AND status = 'open'
          ORDER BY createdAt DESC, id DESC`
      )
      .all(projectId)
    return rows.map((row) => toSuggestionRow(row))
  }

  listDismissedSuggestions(projectId: string, limit: number): SuggestionRow[] {
    this.assertOpen()
    const rows = this.db
      .prepare(
        `SELECT ${ROW_COLUMNS} FROM steward_suggestions
          WHERE projectId = ? AND status = 'dismissed'
          ORDER BY resolvedAt DESC, id DESC
          LIMIT ?`
      )
      .all(projectId, limit)
    return rows.map((row) => toSuggestionRow(row))
  }

  /**
   * No SECRET_LIKE gate on the note, on purpose (§4.10, D-M5-11): title/why/ask arrive from an
   * agent's CLI and are external input, a note is the person's own words in their own ledger — the
   * same trust level as a project note. Do not "complete" the gate here.
   */
  dismissSuggestion(
    projectId: string,
    id: number,
    now: number,
    note: string
  ): StewardDismissResult {
    const trimmed = note.trim()
    // Length is judged before the row is touched, and over-long refuses the whole dismissal:
    // truncating would put words in the person's mouth (§4.10).
    if (trimmed.length > SUGGESTION_NOTE_MAX) {
      return { dismissed: false, reason: 'note-too-long' }
    }
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_suggestions SET status = 'dismissed', resolvedAt = ?, updatedAt = ?, resolutionNote = ?
            WHERE id = ? AND projectId = ? AND status = 'open'`
        )
        .run(now, nextUpdatedAt(this.db), trimmed, id, projectId)
      return Number(changes) === 1 ? { dismissed: true } : { dismissed: false, reason: 'not-open' }
    })
  }

  markSuggestionStarted(projectId: string, id: number, now: number): string | null {
    return this.runSerializedWrite(() => {
      const row = this.db
        .prepare(
          `SELECT ask FROM steward_suggestions WHERE id = ? AND projectId = ? AND status = 'open'`
        )
        .get(id, projectId)
      if (row === undefined) {
        return null
      }
      this.db
        .prepare(
          `UPDATE steward_suggestions SET status = 'started', resolvedAt = ?, updatedAt = ?
            WHERE id = ? AND projectId = ? AND status = 'open'`
        )
        .run(now, nextUpdatedAt(this.db), id, projectId)
      return String(row.ask)
    })
  }

  expireSuggestions(now: number): number {
    return this.runSerializedWrite(() => {
      const { changes } = this.db
        .prepare(
          `UPDATE steward_suggestions SET status = 'expired', resolvedAt = ?, updatedAt = ?
            WHERE status = 'open' AND createdAt <= ?`
        )
        .run(now, nextUpdatedAt(this.db), now - SUGGESTION_TTL_DAYS * DAY_MS)
      return Number(changes)
    })
  }

  /** Whether the run already has a business conclusion: a settled look may not add suggestions. */
  private hasOutcome(runId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM steward_run_outcomes WHERE runId = ? LIMIT 1')
      .get(runId)
    return row !== undefined
  }
}

/** Trimmed, length-checked fields and their normalized key; null when any of it is unacceptable. */
function validatedFields(input: {
  title: string
  why: string
  ask: string
  link: string | null
}): { title: string; why: string; ask: string; link: string | null; key: string | null } | null {
  const title = input.title.trim()
  const why = input.why.trim()
  const ask = input.ask.trim()
  if (title === '' || why === '' || ask === '') {
    return null
  }
  if (
    title.length > SUGGESTION_TITLE_MAX ||
    why.length > SUGGESTION_WHY_MAX ||
    ask.length > SUGGESTION_ASK_MAX
  ) {
    return null
  }
  if ([title, why, ask].some((text) => SECRET_LIKE.some((pattern) => pattern.test(text)))) {
    return null
  }
  if (input.link === null) {
    return { title, why, ask, link: null, key: title }
  }
  const key = normalizedLink(input.link.trim())
  return key === null ? null : { title, why, ask, link: input.link.trim(), key }
}

/**
 * A link's normalized identity (design §4.7): scheme and host lowercased by the URL parser, fragment
 * dropped, trailing slash removed. Two spellings of one page must not slip past a dismissal window.
 */
function normalizedLink(link: string): string | null {
  try {
    const url = new URL(link)
    url.hash = ''
    const href = url.href
    return href.endsWith('/') ? href.slice(0, -1) : href
  } catch {
    return null
  }
}

/** The status column as the type reads it; a value this build cannot read is corruption, not a row. */
function statusOf(value: unknown): SuggestionRow['status'] {
  switch (value) {
    case 'open':
    case 'dismissed':
    case 'expired':
    case 'started':
      return value
    default:
      throw new Error(`a suggestion row carries an unknown status: ${String(value)}`)
  }
}

function toSuggestionRow(row: Record<string, unknown>): SuggestionRow {
  return {
    id: Number(row.id),
    projectId: String(row.projectId),
    runId: String(row.runId),
    key: String(row.key),
    title: String(row.title),
    why: String(row.why),
    ask: String(row.ask),
    link: row.link == null ? null : String(row.link),
    status: statusOf(row.status),
    createdAt: Number(row.createdAt),
    resolvedAt: row.resolvedAt == null ? null : Number(row.resolvedAt),
    updatedAt: Number(row.updatedAt),
    resolutionNote: String(row.resolutionNote)
  }
}
