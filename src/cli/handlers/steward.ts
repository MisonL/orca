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

/**
 * The run fields the CLI always prints. What the launch actually said stays out on purpose: a launch
 * that injects the prompt through argv records "command + the whole first prompt" as `launchCommand`,
 * and `--append-system-prompt` lands there verbatim too, so printing it by default would leak the
 * very text a person typed. `--include-payload` is the explicit opt-in for that raw record.
 */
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
  launchCommand?: string
  agentCommand?: string
  agentArgs?: string
  agentEnv?: Record<string, string>
  providerSessionId: string | null
  startedAt: number
  endedAt: number | null
}

/** An event as printed by default: what happened and when, plus how much payload sits behind it. */
type StewardEventView = {
  id: number
  kind: StewardEvent['kind']
  at: number
  payloadBytes: number
  payload?: string
}

export const STEWARD_HANDLERS: Record<string, CommandHandler> = {
  'steward ledger list': async ({ flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`orca steward ledger list`')
    const ledgerPath = stewardLedgerPath()
    const onlyOpen = flags.has('open')
    const includePayload = flags.has('include-payload')
    // A missing ledger is not an error for a listing: nothing has been recorded yet.
    const runs = ledgerFileExists(ledgerPath)
      ? readLedger(ledgerPath, (store) => store.listRuns({ onlyOpen }))
      : []

    if (json) {
      console.log(
        JSON.stringify({ runs: runs.map((run) => toRunView(run, includePayload)) }, null, 2)
      )
      return
    }
    console.log(
      runs.length === 0
        ? `${onlyOpen ? 'No open steward runs.' : 'No steward runs recorded.'}\nledger: ${ledgerPath}`
        : [
            // The human-readable list carries the same detail the JSON view does, so the spec's
            // promise about --include-payload holds in both shapes.
            ...runs.flatMap((run) => [
              formatRunLine(run, includePayload),
              ...(includePayload ? formatLaunchDetail(run) : [])
            ]),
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

function toRunView(run: StewardRunSummary, includePayload: boolean): StewardRunView {
  const view: StewardRunView = {
    id: run.id,
    state: run.state,
    projectId: run.projectId,
    taskId: run.taskId,
    ptyId: run.ptyId,
    updatedAt: run.updatedAt,
    worktreeId: run.worktreeId,
    cwd: run.cwd,
    environmentId: run.environmentId,
    providerSessionId: run.providerSessionId,
    startedAt: run.startedAt,
    endedAt: run.endedAt
  }
  return includePayload
    ? {
        ...view,
        agentCommand: run.agentCommand,
        agentArgs: run.agentArgs,
        agentEnv: run.agentEnv,
        launchCommand: run.launchCommand
      }
    : view
}

function toEventView(event: StewardEvent, includePayload: boolean): StewardEventView {
  const view: StewardEventView = {
    id: event.id,
    kind: event.kind,
    at: event.at,
    payloadBytes: Buffer.byteLength(event.payload, 'utf8')
  }
  return includePayload ? { ...view, payload: event.payload } : view
}

function formatRunLine(run: StewardRunSummary, includePayload: boolean): string {
  const line = [
    run.id,
    run.state,
    `task ${run.taskId || '-'}`,
    `project ${run.projectId || '-'}`,
    `pty ${run.ptyId || '-'}`,
    `updated ${formatTimestamp(run.updatedAt)}`
  ]
  return (includePayload ? [...line, `launch ${run.launchCommand}`] : line).join('  ')
}

function formatRun(
  run: StewardRunSummary,
  events: readonly StewardEvent[],
  ledgerPath: string,
  includePayload: boolean
): string {
  return [
    formatRunLine(run, includePayload),
    `  worktree ${run.worktreeId || '-'}`,
    `  cwd ${run.cwd}`,
    ...(includePayload ? formatLaunchDetail(run) : []),
    ...formatEvents(events, includePayload),
    `ledger: ${ledgerPath}`
  ].join('\n')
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

function formatEvents(events: readonly StewardEvent[], includePayload: boolean): string[] {
  if (events.length === 0) {
    return ['  events: none recorded']
  }
  return [
    `  events: ${events.length} most recent, oldest first`,
    ...events.map((event) => {
      const head = `  ${formatTimestamp(event.at)}  ${event.kind}`
      return includePayload
        ? `${head}  ${event.payload}`
        : `${head}  (${Buffer.byteLength(event.payload, 'utf8')} bytes)`
    })
  ]
}

function formatTimestamp(at: number): string {
  return Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : 'unknown'
}
