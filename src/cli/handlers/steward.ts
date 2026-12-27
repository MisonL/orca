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
  formatTimestamp,
  toEventView,
  toProjectEventView,
  toRunView
} from './steward-ledger-format'
import {
  digestWord,
  formatDecisions,
  formatVerifyReport,
  toDecisionView,
  verifySnapshot
} from './steward-decision-format'
import { verifyRules } from './steward-verify-rules'
import { migrateCommand } from './steward-migrate'
import { runSuggestCommand } from './steward-suggest'
import { runSuggestionsCommand } from './steward-suggestions'
import { runVerifyCommand } from './steward-verify'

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
    const [runs, projectEvents, costUnavailable] = ledgerFileExists(ledgerPath)
      ? readLedger(ledgerPath, (store) => [
          store.listRuns({ onlyOpen }),
          // Ledger order (oldest first, `(at, id)` ascending), the same order the IPC view reads:
          // the CLI is the recomputation tool, so it must not present a different sequence.
          store.listProjects().flatMap((project) => projectEventsForListing(store, project.id)),
          // D-M5-17: why the last unpriced run ended without a bill, read out of the control plane
          // so a person does not need sqlite to answer "why is this day all estimates".
          store.costUnavailable()
        ])
      : [[], [], null]

    if (json) {
      console.log(
        JSON.stringify(
          {
            runs: runs.map((run) => toRunView(run, includePayload)),
            projectEvents: projectEvents.map((event) => toProjectEventView(event, includePayload)),
            costUnavailable
          },
          null,
          2
        )
      )
      return
    }
    // D-M5-17: the marker answers "why is this day all estimates" without opening sqlite. It names
    // the last run that ended without a bill — a later priced ending does not clear it, so the
    // timestamp is what tells a person how old the answer is.
    const unpricedLine =
      costUnavailable === null
        ? []
        : [
            `unpriced: ${costUnavailable.reason} (run ${costUnavailable.runId}, ${formatTimestamp(costUnavailable.at)})`
          ]
    console.log(
      runs.length === 0 && projectEvents.length === 0
        ? `${onlyOpen ? 'No open steward runs.' : 'No steward runs recorded.'}\n${[...unpricedLine, `ledger: ${ledgerPath}`].join('\n')}`
        : [
            // The human-readable list carries the same detail the JSON view does, so the spec's
            // promise about --include-payload holds in both shapes.
            ...runs.flatMap((run) => [
              formatRunLine(run, includePayload),
              ...(includePayload ? formatLaunchDetail(run) : [])
            ]),
            ...projectEvents.map((event) => formatProjectEventLine(event, includePayload)),
            ...unpricedLine,
            `ledger: ${ledgerPath}`
          ].join('\n')
    )
  },
  'steward ledger show': async ({ flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`orca steward ledger show`')
    const runId = requireRunId(flags)
    const includePayload = flags.has('include-payload')
    const ledgerPath = stewardLedgerPath()
    requireLedgerFile(ledgerPath)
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
  },
  'steward ledger decisions': async ({ flags, json }) => {
    rejectRemoteSelectionFlags(flags, '`orca steward ledger decisions`')
    const ledgerPath = stewardLedgerPath()
    const includeSensitive = flags.has('include-sensitive')
    const verifyId = optionalDecisionId(flags)
    if (verifyId !== null) {
      // `--verify` answers about exactly one row, so a filter or a masking flag beside it would be
      // silently ignored — and `--verify` prints the snapshot unmasked whatever the flag said.
      refuseVerifyCombinations(flags)
      // `--verify` names one row, so a ledger that is not there is missing rather than empty.
      requireLedgerFile(ledgerPath)
      verifyDecision(ledgerPath, verifyId, json)
      return
    }
    // A missing ledger is an empty listing, like `list`: nothing judged yet is not an error.
    const decisions = ledgerFileExists(ledgerPath)
      ? readLedger(ledgerPath, (store) => store.listDecisions(listOptions(flags)))
      : []
    const views = decisions.map((decision) => toDecisionView(decision, includeSensitive))
    console.log(json ? JSON.stringify(views, null, 2) : formatDecisions(views, ledgerPath))
  },
  // Q-M5-8 ①: the queue read a look uses instead of opening the ledger file itself. Reads a snapshot
  // like every other listing, and is no judgement input anywhere.
  'steward ledger suggestions': runSuggestionsCommand,
  // The only steward subcommands that write: verify records one command event, suggest one
  // suggestion, and migrate upgrades the file at the drain point. Everything else reads a snapshot.
  'steward verify': runVerifyCommand,
  'steward suggest': runSuggestCommand,
  'steward migrate': migrateCommand
}

/** Throw the same "no ledger" error `show` uses, so a caller can tell it from "no such row". */
function requireLedgerFile(ledgerPath: string): void {
  if (!ledgerFileExists(ledgerPath)) {
    throw new RuntimeClientError(
      'steward_ledger_missing',
      `No steward ledger at ${ledgerPath}; the Orca app creates it when it first records a run.`
    )
  }
}

/** What `--project` / `--task` narrow the listing to; both omitted lists every decision. */
function listOptions(flags: HandlerContext['flags']): { projectId?: string; taskId?: string } {
  const projectId = optionalValue(flags, 'project')
  const taskId = optionalValue(flags, 'task')
  return {
    ...(projectId === null ? {} : { projectId }),
    ...(taskId === null ? {} : { taskId })
  }
}

/**
 * A filter's value, or null when the flag is absent. A flag named without a value is a usage error
 * rather than "no filter": an unset `--project` would silently widen the listing.
 */
function optionalValue(flags: HandlerContext['flags'], name: 'project' | 'task'): string | null {
  if (!flags.has(name)) {
    return null
  }
  const value = flags.get(name)
  if (typeof value !== 'string' || value.length === 0) {
    throw new RuntimeClientError(
      'invalid_argument',
      `--${name} needs a value. Usage: orca steward ledger decisions --${name} <id>`
    )
  }
  return value
}

/** Flags that mean nothing next to `--verify`, refused rather than accepted and ignored. */
const VERIFY_CONFLICTS: readonly string[] = ['project', 'task', 'include-sensitive']

function refuseVerifyCombinations(flags: HandlerContext['flags']): void {
  const conflicts = VERIFY_CONFLICTS.filter((name) => flags.has(name))
  if (conflicts.length > 0) {
    throw new RuntimeClientError(
      'invalid_argument',
      `--verify answers about one decision, so ${conflicts.map((name) => `--${name}`).join(', ')} cannot be combined with it.`
    )
  }
}

/**
 * Recompute a decision's snapshot digest and print the verdict with the snapshot it digested.
 * `snapshotJson` is printed verbatim: recomputation needs the exact bytes the router digested, and
 * masking them would make the one command that proves a judgement unreplayable (design §8-1). The
 * output says so in the first line and carries `snapshotMasked: false` in JSON (design §5). The
 * snapshot never passes through `toDecisionView` for that reason.
 */
function verifyDecision(ledgerPath: string, decisionId: number, json: boolean): void {
  const decision = readLedger(ledgerPath, (store) => store.getDecision(decisionId))
  if (decision === null) {
    throw new RuntimeClientError(
      'steward_decision_not_found',
      `No steward ledger decision ${String(decisionId)}.`
    )
  }
  const verdict = verifySnapshot(decision)
  // The rules are rejudged too (M4 C-M4-24): a digest-only answer says the bytes are untouched, not
  // that the judgement was honest. `rules` is null only when the row is not rejudgeable at all, and
  // its own `matched` is what the exit code follows.
  const rules = verifyRules(decision)
  // A mismatch exits 1, and --json carries that same number: a caller reading only stdout must not
  // have to guess what the process did.
  // `null` (legacy) is "nothing was shown to be wrong": the digest still counted, so it is not a
  // failure of the command. A false is a mismatch.
  const exitCode = rules.matched === false || !verdict.matched ? 1 : 0
  console.log(
    json
      ? JSON.stringify(
          {
            id: decision.id,
            projectId: decision.projectId,
            triggerId: decision.triggerId,
            rule: decision.rule,
            ruleVersion: decision.ruleVersion,
            snapshotDigest: decision.snapshotDigest,
            digest: digestWord(verdict),
            reason: verdict.reason,
            rules,
            snapshot: decision.snapshotJson,
            snapshotMasked: false,
            exitCode
          },
          null,
          2
        )
      : formatVerifyReport(decision, verdict, ledgerPath, rules)
  )
  if (exitCode !== 0) {
    process.exitCode = exitCode
  }
}

function optionalDecisionId(flags: HandlerContext['flags']): number | null {
  if (!flags.has('verify')) {
    return null
  }
  const value = flags.get('verify')
  // Digits only and at most 15 of them: `Number()` rounds past 2^53, which would silently verify a
  // different row, and a slipped flag (`--verify --json`) must be refused rather than read as an id.
  const decisionId =
    typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(decisionId)) {
    throw new RuntimeClientError(
      'invalid_argument',
      `--verify needs a decision id. Usage: orca steward ledger decisions --verify <decisionId> [--json]`
    )
  }
  return decisionId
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
export function readLedger<TResult>(
  dbPath: string,
  read: (store: LedgerReader) => TResult
): TResult {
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
