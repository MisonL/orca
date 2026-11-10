import { readFileSync } from 'node:fs'
import type { CommandEvent, WorkerReport } from '../../../shared/steward-m3-types'
import { parseWorkerReportFile } from '../../../shared/steward-m3-types'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import { stewardReportPath } from '../dispatch/dispatch-plan'
import type { LedgerReader, LedgerStore } from '../ledger/store'
import type { StewardEvent, StewardRunSummary } from '../ledger/types'
import { collectChangedFiles } from './changed-files'
import { resultSha } from './git-evidence'

/** What the evidence chain reads: the ledger's read half plus the task rows, and one event write. */
export type EvidenceStore = LedgerReader & Pick<LedgerStore, 'listTasks' | 'appendEvent'>

/**
 * Everything a run is judged on, apart from the process fact of how its agent ended (design §2.3,
 * "agent 进程退出码不进入判定"). This is the contract the router's rules and the completion judge read;
 * the worker's own words are only `report`, and only once it matches this run.
 */
export type RunEvidence = {
  /** Every acceptance command the run executed through `orca steward verify`, with its real exit code. */
  commandEvents: CommandEvent[]
  /** The worker's report, or null when it is missing, malformed or names another run. */
  report: WorkerReport | null
  /** The change set from the base commit to now: status, untracked files and `base..HEAD`, merged. */
  changedFiles: string[]
  /** Whether the dispatch declared a read-only task. */
  readonly: boolean
  /**
   * `true` only when the acceptance could not be read at all (malformed `acceptanceJson`); `readonly`
   * is then the honest default `false`, and the report says why.
   */
  readonlyUnreadable: boolean
  /** `git rev-parse HEAD` at dispatch; empty when none was recorded. */
  baseSha: string
  /** `git rev-parse HEAD` at evidence time; empty when the cwd is not a repository. */
  resultSha: string
  /** The run has at least one `evidence-bypass` event: a Bash call that did not go through verify. */
  bypassDetected: boolean
}

/** The events one run's evidence reads: a run's command history, not an unbounded log. */
const EVENT_SCAN_LIMIT = 5_000

/**
 * Read the run's report from `<cwd>/.orca/steward/reports/<runId>.json` (design §2.3). A missing file,
 * unreadable JSON, another run's id or a shape mismatch all answer null — the report is optional
 * input, never a reason to fail the evidence collection. A report that checks out is recorded once as
 * a `report` event, so a second read (or a restart) does not write it again.
 */
export function readWorkerReport(
  store: EvidenceStore,
  run: StewardRunSummary
): WorkerReport | null {
  const file = parseWorkerReportFile(readJsonFile(stewardReportPath(run.cwd, run.id)))
  if (file === null || file.runId !== run.id) {
    return null
  }
  const { summary, commands, risks } = file
  const report: WorkerReport = { summary, commands, risks }
  if (!hasReportEvent(store, run.id)) {
    store.appendEvent({
      runId: run.id,
      kind: 'report',
      payload: JSON.stringify(report),
      at: Date.now()
    })
  }
  return report
}

function hasReportEvent(store: EvidenceStore, runId: string): boolean {
  return store.listEvents(runId, EVENT_SCAN_LIMIT).some((event) => event.kind === 'report')
}

/** A JSON file's value, or null for a missing file, unreadable file or bad JSON. */
function readJsonFile(path: string): unknown {
  try {
    return parseJsonText(readFileSync(path, 'utf8'))
  } catch {
    // ENOENT and EACCES answer the same as bad JSON: nothing the evidence can trust.
    return null
  }
}

/** A stored JSON string's value, or null when it is not JSON. */
function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/** The `command` events as the judge reads them, oldest first, with the ledger id as the evidence ref. */
function commandEventsOf(events: StewardEvent[]): CommandEvent[] {
  return events
    .filter((event) => event.kind === 'command')
    .flatMap((event) => {
      const payload = parseJsonText(event.payload)
      if (typeof payload !== 'object' || payload === null) {
        return []
      }
      const { command, exitCode } = payload as Record<string, unknown>
      return typeof command === 'string' && Number.isInteger(exitCode)
        ? [{ id: String(event.id), command, exitCode: exitCode as number }]
        : []
    })
}

/** `{criteria, readonly}` as the dispatch declared it; anything unreadable answers null. */
function acceptanceReadonly(acceptanceJson: string | null): {
  readonly: boolean
  unreadable: boolean
} {
  if (acceptanceJson === null || acceptanceJson === '') {
    // Nothing declared (a task that predates v8): not read-only, and nothing was lost reading it.
    return { readonly: false, unreadable: false }
  }
  const parsed = parseJsonText(acceptanceJson)
  if (typeof parsed !== 'object' || parsed === null) {
    return { readonly: false, unreadable: true }
  }
  const readonly = (parsed as Record<string, unknown>).readonly
  if (typeof readonly !== 'boolean') {
    return { readonly: false, unreadable: true }
  }
  return { readonly, unreadable: false }
}

/** Gather everything about one run the judge reads (design §2.3). */
export function collectEvidence(store: EvidenceStore, run: StewardRunSummary): RunEvidence {
  const events = store.listEvents(run.id, EVENT_SCAN_LIMIT)
  const baseSha = run.baseSha ?? ''
  const task = store.listTasks().find((candidate) => candidate.id === run.taskId) ?? null
  const acceptance = acceptanceReadonly(task?.acceptanceJson ?? null)
  return {
    commandEvents: commandEventsOf(events),
    report: readWorkerReport(store, run),
    changedFiles: baseSha === '' ? [] : collectChangedFiles(run.cwd, baseSha),
    readonly: acceptance.readonly,
    readonlyUnreadable: acceptance.unreadable,
    baseSha,
    resultSha: resultSha(run.cwd),
    bypassDetected: events.some((event) => event.kind === 'evidence-bypass')
  }
}

/**
 * Whether `orca steward verify` may attribute a command to this run: an in-flight run whose launch
 * has already been taken over by a real process. A run still carrying the `steward-begin:` sentinel
 * was recorded by a dispatch and never started, so a command in that window came from something else.
 */
export function acceptsVerifyCommands(run: StewardRunSummary): boolean {
  return IN_FLIGHT_RUN_STATES.has(run.state) && !run.launchCommand.startsWith(BEGIN_SENTINEL)
}

/** The recipe `beginAttemptRun` writes before anything spawns (see `store-router-dispatch.ts`). */
const BEGIN_SENTINEL = 'steward-begin:'
