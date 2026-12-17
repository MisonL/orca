import { readFileSync } from 'node:fs'
import {
  resolveStartupShell,
  tokenizeStartupCommand
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import type { CommandEvent, WorkerReport } from '../../../shared/steward-m3-types'
import { parseWorkerReportFile } from '../../../shared/steward-m3-types'
import { IN_FLIGHT_RUN_STATES } from '../ledger/run-states'
import { stewardReportPath, VERIFY_WRAPPER } from '../dispatch/dispatch-plan'
import type { LedgerReader, LedgerStore } from '../ledger/store'
import type { StewardEvent, StewardRunSummary } from '../ledger/types'
import { collectChangedFiles } from './changed-files'
import { readResultSha } from './git-evidence'

/** What the evidence chain reads: the ledger's read half (task rows included), and one event write. */
export type EvidenceStore = LedgerReader & Pick<LedgerStore, 'appendEvent'>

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
  /**
   * `true` when the change set is incomplete: a git read behind it failed, or HEAD could not be
   * read at all (a cwd outside any repository, or `baseSha` not a commit this repository holds).
   * `changedFiles` is then whatever was read; an empty list does not mean "nothing changed".
   */
  changedFilesUnreadable: boolean
  /** Whether the dispatch declared a read-only task. */
  readonly: boolean
  /**
   * `true` only when the acceptance could not be read at all (malformed `acceptanceJson`); `readonly`
   * is then the honest default `false`, and the report says why.
   */
  readonlyUnreadable: boolean
  /**
   * The report file exists but could not be read (permissions, a directory in its place, I/O), as
   * opposed to not existing or holding no valid report. `report` is still null; this says why.
   */
  reportUnreadable: boolean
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
 * What one report read found: the report when it checks out, and whether the file could not be read
 * at all (permissions, a directory in its place, I/O) as opposed to missing or malformed.
 */
export type WorkerReportRead = { report: WorkerReport | null; unreadable: boolean }

/**
 * Read the run's report from `<cwd>/.orca/steward/reports/<runId>.json` (design §2.3), once. A
 * missing file, unreadable file, bad JSON, another run's id or a shape mismatch all answer a null
 * report — the report is optional input, never a reason to fail the evidence collection. A report
 * that checks out is recorded as a `report` event; the events are the history, so a rewritten report
 * adds a new event and an unchanged one writes nothing.
 */
export function readWorkerReportRead(
  store: EvidenceStore,
  run: StewardRunSummary
): WorkerReportRead {
  const fileRead = readJsonFile(stewardReportPath(run.cwd, run.id))
  const file = fileRead.readable ? parseWorkerReportFile(fileRead.value) : null
  if (file === null || file.runId !== run.id) {
    return { report: null, unreadable: fileRead.unreadable }
  }
  const { summary, commands, risks } = file
  const report: WorkerReport = { summary, commands, risks }
  const payload = JSON.stringify(report)
  if (latestReportPayload(store, run.id) !== payload) {
    store.appendEvent({ runId: run.id, kind: 'report', payload, at: Date.now() })
  }
  return { report, unreadable: false }
}

/** The payload of the run's most recent `report` event, or null when it has none. */
function latestReportPayload(store: EvidenceStore, runId: string): string | null {
  const reports = store
    .listEvents(runId, EVENT_SCAN_LIMIT)
    .filter((event) => event.kind === 'report')
  return reports.at(-1)?.payload ?? null
}

type JsonFileRead =
  | { readable: true; unreadable: boolean; value: unknown }
  | { readable: false; unreadable: boolean; value: null }

/** A JSON file's value; unreadable means other than "not there at all" (permissions, I/O). */
function readJsonFile(path: string): JsonFileRead {
  try {
    return { readable: true, unreadable: false, value: parseJsonText(readFileSync(path, 'utf8')) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { readable: false, unreadable: code !== 'ENOENT', value: null }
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
export async function collectEvidence(
  store: EvidenceStore,
  run: StewardRunSummary
): Promise<RunEvidence> {
  const events = store.listEvents(run.id, EVENT_SCAN_LIMIT)
  const baseSha = run.baseSha ?? ''
  const task = store.listTasks().find((candidate) => candidate.id === run.taskId) ?? null
  const acceptance = acceptanceReadonly(task?.acceptanceJson ?? null)
  const reportRead = readWorkerReportRead(store, run)
  // No recorded base means no range to ask git for: the change set cannot be complete.
  const changed =
    baseSha === '' ? { paths: [], unreadable: true } : await collectChangedFiles(run.cwd, baseSha)
  const head = await readResultSha(run.cwd)
  return {
    commandEvents: commandEventsOf(events),
    report: reportRead.report,
    reportUnreadable: reportRead.unreadable,
    changedFiles: changed.paths,
    changedFilesUnreadable: changed.unreadable || !head.ok,
    readonly: acceptance.readonly,
    readonlyUnreadable: acceptance.unreadable,
    baseSha,
    resultSha: head.text,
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

/**
 * Whether a command the worker reported is the one the ledger recorded (design §2.3: the report's
 * commands must hit the `command` events, original string equal). The ledger records the line in its
 * shell-quoted form (`node -e 'process.exit(3)'`) while a report often quotes the raw text, so both
 * are tokenized with the host shell's rules and compared as token vectors; when either does not
 * parse as a shell line, the comparison falls back to exact text.
 *
 * A report may also quote the whole line the worker typed, which carries the `VERIFY_WRAPPER` the
 * dispatch mandates; the ledger records the command behind that wrapper, so stripping it first is
 * matching one command's two names, not loosening the rule: a report can only match a command that
 * was actually recorded.
 *
 * The shell consumes trailing redirections and pipelines (`2>&1`, `> file`, `| head`) before verify
 * sees its argv, so a report that quotes them still names the recorded command; `commandsMatchPlumbing`
 * reconciles that tail, and only that tail — a chained or backgrounded command never matches.
 */
export function commandsMatch(reported: string, recorded: string): boolean {
  return (
    commandsMatchLine(reported, recorded) ||
    commandsMatchLine(behindVerifyWrapper(reported), recorded) ||
    commandsMatchPlumbing(reported, recorded) ||
    commandsMatchPlumbing(behindVerifyWrapper(reported), recorded)
  )
}

/** The command behind `orca steward verify --`, or the report's text when it carries no wrapper. */
function behindVerifyWrapper(reported: string): string {
  const trimmed = reported.trim()
  const prefix = `${VERIFY_WRAPPER.trimEnd()} `
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : reported
}

function commandsMatchLine(reported: string, recorded: string): boolean {
  if (reported === recorded) {
    return true
  }
  const shell = resolveStartupShell(process.platform)
  const reportedTokens = tokenizeStartupCommand(reported, shell)
  const recordedTokens = tokenizeStartupCommand(recorded, shell)
  if (!reportedTokens.ok || !recordedTokens.ok) {
    return false
  }
  return (
    reportedTokens.tokens.length === recordedTokens.tokens.length &&
    reportedTokens.tokens.every((token, index) => token === recordedTokens.tokens[index])
  )
}

/**
 * The head of a reported line that carries trailing shell plumbing — the command verify actually
 * saw — or null when the line has none, or when what follows the first unquoted operator is not
 * plumbing: `;`, `&&`, `||` and a background `&` chain another command and never match.
 */
function commandsMatchPlumbing(reported: string, recorded: string): boolean {
  const head = shellHeadOf(reported)
  return head !== null && commandsMatchLine(head, recorded)
}

/** The command before a line's trailing redirection/pipe, or null when the line is not that shape. */
function shellHeadOf(line: string): string | null {
  const operator = firstUnquotedOperator(line)
  if (operator === null) {
    return null
  }
  const { index, char } = operator
  if (char === ';' || char === '\n') {
    return null
  }
  if (char === '&' && line[index + 1] !== '>') {
    return null
  }
  if (char === '|' && line[index + 1] === '|') {
    return null
  }
  const tail = line.slice(index)
  if (!tailIsPlumbing(tail)) {
    return null
  }
  // A file descriptor written right before `<`/`>` (`2>&1`, `2> err.log`) belongs to the redirection,
  // not to the command — but only when it is a word of its own, not the end of `cmd2>file`.
  let headEnd = index
  if (char === '<' || char === '>') {
    let digitsStart = index
    while (digitsStart > 0 && line[digitsStart - 1] >= '0' && line[digitsStart - 1] <= '9') {
      digitsStart -= 1
    }
    if (digitsStart < index && (digitsStart === 0 || /\s/.test(line[digitsStart - 1]))) {
      headEnd = digitsStart
    }
  }
  return line.slice(0, headEnd).trimEnd()
}

/** The first unquoted control operator in `line`, with its index; null when there is none. */
function firstUnquotedOperator(line: string): { index: number; char: string } | null {
  let quote: "'" | '"' | null = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote === "'") {
      if (char === "'") {
        quote = null
      }
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        index += 1
      } else if (char === '"') {
        quote = null
      }
      continue
    }
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (';&|<>'.includes(char) || char === '\n') {
      return { index, char }
    }
  }
  return null
}

/**
 * Whether everything from the first operator on is redirections and pipelines only: no `;`, newline,
 * `||`, or `&` outside `>&`, `&>` and `|&`.
 */
function tailIsPlumbing(tail: string): boolean {
  let quote: "'" | '"' | null = null
  for (let index = 0; index < tail.length; index += 1) {
    const char = tail[index]
    if (quote === "'") {
      if (char === "'") {
        quote = null
      }
      continue
    }
    if (quote === '"') {
      if (char === '\\') {
        index += 1
      } else if (char === '"') {
        quote = null
      }
      continue
    }
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === ';' || char === '\n') {
      return false
    }
    if (char === '&') {
      const previous = tail[index - 1]
      const next = tail[index + 1]
      if (previous !== '>' && previous !== '|' && next !== '>') {
        return false
      }
      continue
    }
    if (char === '|' && tail[index + 1] === '|') {
      return false
    }
  }
  return quote === null
}
