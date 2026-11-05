import { join } from 'node:path'
import type { CommandHandler, HandlerContext } from '../dispatch'
import { RuntimeClientError } from '../runtime/types'
import { resolveLaunchUserDataPath } from '../runtime/launch-user-data-path'
import { rejectRemoteSelectionFlags } from '../remote-selection-flag-rejection'
import {
  LEDGER_FILE_NAME,
  STEWARD_LEDGER_UNREADABLE,
  type LedgerStore
} from '../../main/steward/ledger/store'
import {
  ledgerFileExists,
  openLedgerReadOnly
} from '../../main/steward/ledger/open-ledger-readonly'
import type { RunState, StewardEvent, StewardRunSummary } from '../../main/steward/ledger/types'

/** How many of a run's most recent events `show` prints; the ledger keeps every one of them. */
const RECENT_EVENT_LIMIT = 20

/**
 * Where the desktop app keeps its ledger, resolved the way the CLI resolves any profile: an explicit
 * ORCA_USER_DATA_PATH wins, a dev build falls back to ORCA_DEV_USER_DATA_PATH, and both end at the
 * platform's orca directory. `getAppEnvironment()` is not usable here — it is never installed in the
 * CLI process, so reading it would throw instead of resolving a path.
 */
export function stewardLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveLaunchUserDataPath(env), LEDGER_FILE_NAME)
}

/** The fields the CLI prints for a run. `agentEnv` and `agentArgs` stay out: they can carry tokens. */
type StewardRunView = {
  id: string
  state: RunState
  projectId: string
  taskId: string
  ptyId: string
  updatedAt: number
  worktreeId: string
  cwd: string
  environmentId: string
  launchCommand: string
  providerSessionId: string | null
  startedAt: number
  endedAt: number | null
}

export const STEWARD_HANDLERS: Record<string, CommandHandler> = {
  'steward ledger list': async ({ flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`orca steward ledger list`')
    const ledgerPath = stewardLedgerPath()
    const onlyOpen = flags.has('open')
    // A missing ledger is not an error for a listing: nothing has been recorded yet.
    const runs = ledgerFileExists(ledgerPath)
      ? readLedger(ledgerPath, (store) => store.listRuns({ onlyOpen }))
      : []

    if (json) {
      console.log(JSON.stringify({ runs: runs.map(toRunView) }, null, 2))
      return
    }
    console.log(
      runs.length === 0
        ? `${onlyOpen ? 'No open steward runs.' : 'No steward runs recorded.'}\nledger: ${ledgerPath}`
        : [...runs.map(formatRunLine), `ledger: ${ledgerPath}`].join('\n')
    )
  },
  'steward ledger show': async ({ flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`orca steward ledger show`')
    const runId = requireRunId(flags)
    const ledgerPath = stewardLedgerPath()
    if (!ledgerFileExists(ledgerPath)) {
      throw new RuntimeClientError(
        'steward_ledger_missing',
        `No steward ledger at ${ledgerPath}; the Orca app creates it when it first records a run.`
      )
    }
    const found = readLedger(ledgerPath, (store) => {
      const run = store.getRun(runId)
      return run === null ? null : { run, events: store.listEvents(runId, RECENT_EVENT_LIMIT) }
    })
    if (found === null) {
      throw new RuntimeClientError('steward_run_not_found', `No steward ledger run ${runId}.`)
    }

    if (json) {
      console.log(JSON.stringify({ run: toRunView(found.run), events: found.events }, null, 2))
      return
    }
    console.log(formatRun(found.run, found.events, ledgerPath))
  }
}

function requireRunId(flags: HandlerContext['flags']): string {
  const runId = flags.get('run')
  if (typeof runId !== 'string' || runId.length === 0) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Missing required <runId>. Usage: orca steward ledger show <runId> [--json]'
    )
  }
  return runId
}

/**
 * Open the ledger for reading and hand it to `read`, closing it afterwards. Opening failures are the
 * ledger-unreadable family; a row the store refuses to represent is too, so it is reported the same
 * way instead of surfacing as a runtime_error.
 */
function readLedger<TResult>(dbPath: string, read: (store: LedgerStore) => TResult): TResult {
  let store: LedgerStore
  try {
    store = openLedgerReadOnly(dbPath)
  } catch (error) {
    throw asUnreadable(error)
  }
  try {
    return read(store)
  } catch (error) {
    throw asUnreadable(error)
  } finally {
    store.close()
  }
}

function asUnreadable(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(STEWARD_LEDGER_UNREADABLE)
    ? new RuntimeClientError(STEWARD_LEDGER_UNREADABLE, message)
    : error
}

function toRunView(run: StewardRunSummary): StewardRunView {
  return {
    id: run.id,
    state: run.state,
    projectId: run.projectId,
    taskId: run.taskId,
    ptyId: run.ptyId,
    updatedAt: run.updatedAt,
    worktreeId: run.worktreeId,
    cwd: run.cwd,
    environmentId: run.environmentId,
    launchCommand: run.launchCommand,
    providerSessionId: run.providerSessionId,
    startedAt: run.startedAt,
    endedAt: run.endedAt
  }
}

function formatRunLine(run: StewardRunSummary): string {
  return [
    run.id,
    run.state,
    `task ${run.taskId || '-'}`,
    `project ${run.projectId || '-'}`,
    `pty ${run.ptyId || '-'}`,
    `updated ${formatTimestamp(run.updatedAt)}`
  ].join('  ')
}

function formatRun(
  run: StewardRunSummary,
  events: readonly StewardEvent[],
  ledgerPath: string
): string {
  return [
    formatRunLine(run),
    `  worktree ${run.worktreeId || '-'}`,
    `  cwd ${run.cwd}`,
    `  launch ${run.launchCommand}`,
    ...formatEvents(events),
    `ledger: ${ledgerPath}`
  ].join('\n')
}

function formatEvents(events: readonly StewardEvent[]): string[] {
  if (events.length === 0) {
    return ['  events: none recorded']
  }
  return [
    `  events: ${events.length} most recent, oldest first`,
    ...events.map((event) => `  ${formatTimestamp(event.at)}  ${event.kind}  ${event.payload}`)
  ]
}

function formatTimestamp(at: number): string {
  return Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : 'unknown'
}
