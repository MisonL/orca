import { existsSync } from 'node:fs'
import type { HandlerContext } from '../dispatch'
import { openLedgerDatabase } from '../../main/steward/ledger/open-ledger'
import { STEWARD_RUN_ENV } from '../../main/steward/ledger/record-launch'
import { ledgerStoreOn } from '../../main/steward/ledger/store'
import type { SuggestionWriteResult } from '../../main/steward/ledger/store-suggestions'
import { stewardLedgerPath } from './steward'

/**
 * `orca steward suggest` (M5 §4.7): the worker-side half of a look. The run comes from the
 * environment a dispatch writes into the worker's terminal (`ORCA_STEWARD_RUN`); the task is read
 * from the run's own ledger row, never from the process — `ORCA_STEWARD_TASK` is a hint the worker
 * could rewrite, and identity is the ledger's to say (final review F2). The ledger is the owner's
 * own file, and the write is the store's one transaction — identity, the run's open outcome, the
 * per-run budget, the key window and secret-like text are all judged there, so this handler only
 * refuses what it can see and relays the store's reason for the rest.
 */

/** A refusal exits 2 — nothing was written — and the reason is one line on stderr. */
const REFUSED_EXIT_CODE = 2

type SuggestFields = { title: string; why: string; ask: string; link: string | null }

/** The handler itself. Every refusal exits 2 and writes nothing; only a real write exits 0. */
export async function runSuggestCommand(ctx: HandlerContext): Promise<void> {
  if (ctx.json) {
    return refuse('it writes one suggestion and has no --json output.')
  }
  const fields = suggestFieldsOf(ctx.flags)
  if (fields === null) {
    return refuse(
      'invalid: --title, --why and --ask are required (each with a value); --link is optional.'
    )
  }
  const runId = process.env[STEWARD_RUN_ENV] ?? ''
  if (runId === '') {
    return refuse(`not inside a dispatched steward run: ${STEWARD_RUN_ENV} names none.`)
  }
  const ledgerPath = stewardLedgerPath()
  if (!existsSync(ledgerPath)) {
    return refuse(`no steward ledger at ${ledgerPath}.`)
  }
  // Never migrate here, for the reason verify gives: only the owner upgrades the file, at its drain
  // point (§6.3). A worker writing mid-run must not reshape the file under another reader.
  const store = ledgerStoreOn(openLedgerDatabase(ledgerPath, { allowMigrate: false }))
  let result: SuggestionWriteResult | null = null
  try {
    const run = store.getRun(runId)
    if (run !== null) {
      result = store.suggestForRun({
        taskId: run.taskId,
        runId,
        ...fields,
        now: Date.now()
      })
    }
  } finally {
    store.close()
  }
  if (result === null) {
    return refuse(`run ${JSON.stringify(runId)} is not in the ledger.`)
  }
  if (!result.written) {
    return refuse(`not written (${result.reason}).`)
  }
  console.log(`suggestion ${String(result.id)}`)
}

/**
 * The four flags as the store takes them; null when a required one is absent or carries no value at
 * all (a bare flag parses as `true`). Emptiness, length and secret-like text are the store's to
 * judge: one verdict for one input, never a second opinion here.
 */
function suggestFieldsOf(flags: HandlerContext['flags']): SuggestFields | null {
  const title = flags.get('title')
  const why = flags.get('why')
  const ask = flags.get('ask')
  if (typeof title !== 'string' || typeof why !== 'string' || typeof ask !== 'string') {
    return null
  }
  const link = flags.get('link')
  if (link === undefined) {
    return { title, why, ask, link: null }
  }
  if (typeof link !== 'string') {
    return null
  }
  return { title, why, ask, link }
}

/** Refuse with one line on stderr; not a thrown error, which the CLI would report as exit 1. */
function refuse(message: string): void {
  console.error(`steward suggest: ${message}`)
  process.exitCode = REFUSED_EXIT_CODE
}
