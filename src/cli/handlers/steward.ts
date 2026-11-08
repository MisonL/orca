import { join } from 'node:path'
import type { CommandHandler, HandlerContext } from '../dispatch'
import { RuntimeClientError } from '../runtime/types'
import { resolveLaunchUserDataPath } from '../runtime/launch-user-data-path'
import { rejectRemoteSelectionFlags } from '../remote-selection-flag-rejection'
import {
  LEDGER_FILE_NAME,
  STEWARD_LEDGER_UNREADABLE,
  type LedgerReader
} from '../../main/steward/ledger/store'
import {
  ledgerFileExists,
  openLedgerReadOnly
} from '../../main/steward/ledger/open-ledger-readonly'
import type { StewardProjectEvent, StewardRunSummary } from '../../main/steward/ledger/types'
import { isPendingProjectEventView } from '../../shared/steward-view-types'
import {
  formatProjectEventLine,
  formatRun,
  formatRunLine,
  toEventView,
  toProjectEventView,
  toRunView
} from './steward-ledger-format'

/** How many of a run's most recent events `show` prints; the ledger keeps every one of them. */
const RECENT_EVENT_LIMIT = 20

/** How many of a project's most recent events `list` carries; the ledger keeps every one of them. */
const RECENT_PROJECT_EVENT_LIMIT = 20

/**
 * One project's events as `list` carries them: the most recent window plus every launch failure
 * still waiting on a person, deduplicated by id and back in ledger order. `needs-human`-class rows
 * are never deleted, so the window alone would drop an old blocker — and then the view's pending
 * count could not be recomputed from this listing (§5). The extra rows carry the same non-sensitive
 * shape as the windowed ones; payloads stay behind `--include-payload`.
 */
function projectEventsForListing(store: LedgerReader, projectId: string): StewardProjectEvent[] {
  const recent = store.listProjectEvents(projectId, RECENT_PROJECT_EVENT_LIMIT)
  const pending = store.listProjectEvents(projectId).filter(isPendingProjectEventView)
  if (pending.length === 0) {
    return recent
  }
  const byId = new Map(recent.map((event) => [event.id, event]))
  for (const event of pending) {
    if (!byId.has(event.id)) {
      byId.set(event.id, event)
    }
  }
  return [...byId.values()].sort((left, right) => left.at - right.at || left.id - right.id)
}

/**
 * Where the desktop app keeps its ledger, resolved the way the CLI resolves any profile: an explicit
 * ORCA_USER_DATA_PATH wins, a dev build falls back to ORCA_DEV_USER_DATA_PATH, and both end at the
 * platform's orca directory. `getAppEnvironment()` is not usable here — it is never installed in the
 * CLI process, so reading it would throw instead of resolving a path.
 */
export function stewardLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveLaunchUserDataPath(env), LEDGER_FILE_NAME)
}

export const STEWARD_HANDLERS: Record<string, CommandHandler> = {
  'steward ledger list': async ({ flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`orca steward ledger list`')
    const ledgerPath = stewardLedgerPath()
    const onlyOpen = flags.has('open')
    const includePayload = flags.has('include-payload')
    // A missing ledger is not an error for a listing: nothing has been recorded yet.
    const [runs, projectEvents] = ledgerFileExists(ledgerPath)
      ? readLedger(ledgerPath, (store) => [
          store.listRuns({ onlyOpen }),
          // Ledger order (oldest first, `(at, id)` ascending), the same order the IPC view reads:
          // the CLI is the recomputation tool, so it must not present a different sequence.
          store.listProjects().flatMap((project) => projectEventsForListing(store, project.id))
        ])
      : [[], []]

    if (json) {
      console.log(
        JSON.stringify(
          {
            runs: runs.map((run) => toRunView(run, includePayload)),
            projectEvents: projectEvents.map((event) => toProjectEventView(event, includePayload))
          },
          null,
          2
        )
      )
      return
    }
    console.log(
      runs.length === 0 && projectEvents.length === 0
        ? `${onlyOpen ? 'No open steward runs.' : 'No steward runs recorded.'}\nledger: ${ledgerPath}`
        : [
            // The human-readable list carries the same detail the JSON view does, so the spec's
            // promise about --include-payload holds in both shapes.
            ...runs.flatMap((run) => [
              formatRunLine(run, includePayload),
              ...(includePayload ? formatLaunchDetail(run) : [])
            ]),
            ...projectEvents.map((event) => formatProjectEventLine(event, includePayload)),
            `ledger: ${ledgerPath}`
          ].join('\n')
    )
  },
  'steward ledger show': async ({ flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`orca steward ledger show`')
    const runId = requireRunId(flags)
    const includePayload = flags.has('include-payload')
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
      console.log(
        JSON.stringify(
          {
            run: toRunView(found.run, includePayload),
            events: found.events.map((event) => toEventView(event, includePayload))
          },
          null,
          2
        )
      )
      return
    }
    console.log(formatRun(found.run, found.events, ledgerPath, includePayload))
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
 * Read the ledger and hand it to `read`, closing the snapshot afterwards. Every way the read can
 * fail is reported as the ledger-unreadable family, so a caller can tell "this ledger cannot be
 * read" apart from its own mistakes.
 */
function readLedger<TResult>(dbPath: string, read: (store: LedgerReader) => TResult): TResult {
  let store: LedgerReader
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

function formatLaunchDetail(run: StewardRunSummary): string[] {
  return [
    `  command ${run.agentCommand || '-'}`,
    `  args ${run.agentArgs || '-'}`,
    `  env ${formatEnv(run.agentEnv)}`
  ]
}

function formatEnv(env: Record<string, string>): string {
  const entries = Object.entries(env)
  return entries.length === 0 ? '-' : entries.map(([key, value]) => `${key}=${value}`).join(', ')
}
