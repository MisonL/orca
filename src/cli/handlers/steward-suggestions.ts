/**
 * `orca steward ledger suggestions` (M5 §4.12, Q-M5-8 ①): the supported read of the suggestion
 * queue a look must not duplicate. It prints what the pane shows — key, status, title, when it was
 * created and when it closed — out of the store's own projection, never out of SQL written here.
 * Read-only: the ledger is a snapshot copy, and nothing here is a judgement input.
 */
import type { HandlerContext } from '../dispatch'
import { ledgerFileExists } from '../../main/steward/ledger/open-ledger-readonly'
import { STEWARD_RUN_ENV } from '../../main/steward/ledger/record-launch'
import {
  DISMISS_WINDOW_DAYS,
  type SuggestionRow
} from '../../main/steward/ledger/store-suggestions'
import { readLedger, stewardLedgerPath } from './steward'

/** A refusal exits 2 — nothing was read — and the reason is one line on stderr. */
const REFUSED_EXIT_CODE = 2

/** How many dismissed rows travel: the pane keeps the same small window, newest first. */
const DISMISSED_LIST_LIMIT = 10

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

function lineOf(row: SuggestionRow): SuggestionLine {
  return {
    key: row.key,
    status: row.status,
    title: row.title,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt
  }
}

export async function runSuggestionsCommand(ctx: HandlerContext): Promise<void> {
  const flag = ctx.flags.get('project')
  if (flag !== undefined && typeof flag !== 'string') {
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
    if (asked !== '') {
      print({ projectId: asked, open: [], dismissed: [] }, ctx.json)
      return
    }
    return refuse(`no steward ledger at ${ledgerPath}.`)
  }
  const snapshot = readLedger(ledgerPath, (store): SuggestionsSnapshot | null => {
    // Inside a look run the project comes from the run row, never from the prompt's guessing.
    const projectId = asked !== '' ? asked : (store.getRun(runId)?.projectId ?? '')
    if (projectId === '') {
      return null
    }
    return {
      projectId,
      open: store.listSuggestions(projectId).map(lineOf),
      dismissed: store.listDismissedSuggestions(projectId, DISMISSED_LIST_LIMIT).map(lineOf)
    }
  })
  if (snapshot === null) {
    return refuse(`run ${JSON.stringify(runId)} is not in the ledger.`)
  }
  print(snapshot, ctx.json)
}

function print(snapshot: SuggestionsSnapshot, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(snapshot, null, 2))
    return
  }
  console.log(
    `${snapshot.projectId}: ${snapshot.open.length} open, ${snapshot.dismissed.length} dismissed ` +
      `(the dismissed ones within the ${DISMISS_WINDOW_DAYS}-day window)`
  )
  for (const line of [...snapshot.open, ...snapshot.dismissed]) {
    console.log(
      `${line.status}  ${stamp(line.createdAt)}  ${line.key}  ${line.title.replace(/\s+/g, ' ')}`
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
