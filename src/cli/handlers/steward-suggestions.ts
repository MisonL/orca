/**
 * `orca steward ledger suggestions` (M5 §4.12, Q-M5-8 ①): the supported read of the suggestion
 * queue a look must not duplicate. It answers for one project — its open rows, plus the dismissed
 * rows still inside the window that keeps a key closed — out of the store's own projection, never
 * out of SQL written here. Read-only: the ledger is a snapshot copy, and nothing here feeds a
 * judgement.
 */
import type { HandlerContext } from '../dispatch'
import { rejectRemoteSelectionFlags } from '../remote-selection-flag-rejection'
import { ledgerFileExists } from '../../main/steward/ledger/open-ledger-readonly'
import { STEWARD_RUN_ENV } from '../../main/steward/ledger/record-launch'
import {
  DISMISS_WINDOW_DAYS,
  DISMISSED_LIST_LIMIT,
  type SuggestionRow
} from '../../main/steward/ledger/store-suggestions'
import { readLedger, stewardLedgerPath } from './steward'
import type { LedgerReader } from '../../main/steward/ledger/store'

/** A refusal exits 2 — nothing was read — and the reason is one line on stderr. */
const REFUSED_EXIT_CODE = 2

const DAY_MS = 24 * 60 * 60 * 1000

export type SuggestionLine = {
  key: string
  status: SuggestionRow['status']
  title: string
  createdAt: number
  resolvedAt: number | null
}

type SuggestionsSnapshot = {
  projectId: string
  open: SuggestionLine[]
  dismissed: SuggestionLine[]
}

/** A refusal carries the sentence, because each empty answer says something different. */
type SuggestionsRead = SuggestionsSnapshot | { refusal: string }

function lineOf(row: SuggestionRow): SuggestionLine {
  return {
    key: row.key,
    status: row.status,
    title: row.title,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt
  }
}

/**
 * Only a dismissal inside the window still closes its key (§4.7); an older one is history, and
 * listing it would tell a look its queue blocks more than it does. The store answers newest
 * resolution first, so the in-window rows are a prefix of what it returns — the slice loses none.
 */
function withinDismissalWindow(rows: SuggestionRow[], now: number): SuggestionRow[] {
  const notBefore = now - DISMISS_WINDOW_DAYS * DAY_MS
  return rows.filter((row) => row.resolvedAt !== null && row.resolvedAt > notBefore)
}

function answerFor(store: LedgerReader, asked: string, runId: string): SuggestionsRead {
  const runRow = runId === '' ? null : (store.getRun(runId) ?? null)
  if (runRow === null && runId !== '') {
    return { refusal: `run ${JSON.stringify(runId)} is not in the ledger.` }
  }
  const runProject = runRow?.projectId ?? ''
  if (asked !== '' && runProject !== '' && asked !== runProject) {
    return {
      refusal: `--project ${JSON.stringify(asked)} is not the project of run ${JSON.stringify(runId)} (${JSON.stringify(runProject)}).`
    }
  }
  const projectId = runProject !== '' ? runProject : asked
  if (runRow !== null && projectId === '') {
    return { refusal: `run ${JSON.stringify(runId)} has no project of its own in the ledger.` }
  }
  if (!store.listProjects().some((project) => project.id === projectId)) {
    return { refusal: `project ${JSON.stringify(projectId)} is not in the ledger.` }
  }
  const now = Date.now()
  return {
    projectId,
    open: store.listSuggestions(projectId).map(lineOf),
    dismissed: withinDismissalWindow(
      store.listDismissedSuggestions(projectId, DISMISSED_LIST_LIMIT),
      now
    ).map(lineOf)
  }
}

export async function runSuggestionsCommand(ctx: HandlerContext): Promise<void> {
  rejectRemoteSelectionFlags(ctx.flags, '`orca steward ledger suggestions`')
  const flag = ctx.flags.get('project')
  if (flag !== undefined && (typeof flag !== 'string' || flag.trim() === '')) {
    return refuse('--project needs a value.')
  }
  const asked = typeof flag === 'string' ? flag.trim() : ''
  const runId = process.env[STEWARD_RUN_ENV] ?? ''
  if (asked === '' && runId === '') {
    return refuse(
      'name --project <id>, or run inside a dispatched steward run (no run in the environment).'
    )
  }
  const ledgerPath = stewardLedgerPath()
  if (!ledgerFileExists(ledgerPath)) {
    // Like `list`/`decisions`: a missing ledger is an empty listing when the project is named.
    if (asked !== '' && runId === '') {
      print({ projectId: asked, open: [], dismissed: [] }, ctx.json)
      return
    }
    return refuse(`no steward ledger at ${ledgerPath}.`)
  }
  const answer = readLedger(ledgerPath, (store) => answerFor(store, asked, runId))
  if ('refusal' in answer) {
    return refuse(answer.refusal)
  }
  print(answer, ctx.json)
}

function print(snapshot: SuggestionsSnapshot, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(snapshot, null, 2))
    return
  }
  console.log(
    `${snapshot.projectId}: ${snapshot.open.length} open, ${snapshot.dismissed.length} dismissed ` +
      `(dismissed keys still close a suggestion for ${DISMISS_WINDOW_DAYS} days)`
  )
  for (const line of [...snapshot.open, ...snapshot.dismissed]) {
    const closed = line.resolvedAt === null ? '-'.repeat(19) : stamp(line.resolvedAt)
    console.log(
      `${line.status}  ${stamp(line.createdAt)}  closed ${closed}  ${line.key}  ${line.title.replace(/\s+/g, ' ')}`
    )
  }
}

function stamp(at: number): string {
  return new Date(at).toISOString().slice(0, 19).replace('T', ' ')
}

/** Refuse with one line on stderr; not a thrown error, which the CLI would report as exit 1. */
function refuse(message: string): void {
  console.error(`steward ledger suggestions: ${message}`)
  process.exitCode = REFUSED_EXIT_CODE
}
