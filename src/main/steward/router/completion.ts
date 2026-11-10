import type {
  AcceptanceConclusion,
  CommandEvent,
  WorkerReport
} from '../../../shared/steward-m3-types'
import { commandsMatch } from './evidence'
import type { RunEvidence } from './evidence'

/**
 * The completion judge (design §2.3): whether one run's output may count. Two pure functions over
 * the evidence `collectEvidence` read — no IO, no clock, no ledger write; they answer what the facts
 * support, and the settlement that records the answer is somebody else's business.
 *
 * The split the design fixes: the worker's words (`report`) are the claim, the ledger's `command`
 * events and the git change set are the evidence, and the agent process's exit code is neither.
 */

/**
 * What counts as a documentation-only path (design §2.3): a README, anything under the root `docs/`
 * (or `doc/`), and the three markup extensions. Read from the path alone — this is the design's
 * list, not a guess about a file's content.
 */
export const DEFAULT_DOC_ONLY: readonly RegExp[] = [/^README/i, /^(docs?)\//, /\.(md|txt|rst)$/i]

/**
 * Whether a report is evidence the run happened as claimed: it exists, it lists commands, every
 * command hit a recorded `command` event carrying the same exit code, the last command exited 0,
 * the change set is not documentation only, both SHAs are known, and nothing bypassed `verify`.
 *
 * `reasons` is empty exactly when `acceptable` is true, and every entry names the command or the
 * field at fault, so a card can say *why* the run did not count without a second lookup.
 */
export function assessReport(
  report: WorkerReport | null,
  evidence: RunEvidence
): { acceptable: boolean; reasons: string[] } {
  const reasons =
    report === null ? [missingReportReason(evidence)] : reportReasons(report, evidence)
  return { acceptable: reasons.length === 0, reasons }
}

/** Why there is nothing to settle: the file could not be read, or the run never wrote one. */
function missingReportReason(evidence: RunEvidence): string {
  return evidence.reportUnreadable
    ? 'the report file exists but could not be read'
    : 'the run left no report to assess'
}

/** Everything wrong with a report that exists, one sentence per fact. */
function reportReasons(report: WorkerReport, evidence: RunEvidence): string[] {
  const reasons: string[] = []
  if (report.commands.length === 0) {
    reasons.push('the report lists no commands')
  }
  if (evidence.commandEvents.length === 0) {
    reasons.push('the run recorded no command events')
  }
  reasons.push(...unrecordedCommandReasons(report.commands, evidence.commandEvents))
  const last = report.commands.at(-1)
  if (last !== undefined && last.exitCode !== 0) {
    reasons.push(`the last command \`${last.command}\` exited ${String(last.exitCode)}, not 0`)
  }
  reasons.push(...shaReasons(evidence), ...changeScopeReasons(evidence))
  if (evidence.bypassDetected) {
    reasons.push('the run ran commands without `orca steward verify` (an evidence-bypass event)')
  }
  return reasons
}

/**
 * Every reported command must hit a recorded `command` event with the same exit code. The comparison
 * is `commandsMatch`, the one place the ledger's shell-quoted line and the report's raw text are
 * reconciled (design §2.3). Events are not consumed: they are the record of what ran, so the
 * report's only job here is not to claim a run that never happened.
 */
function unrecordedCommandReasons(
  reported: WorkerReport['commands'],
  recorded: CommandEvent[]
): string[] {
  return reported.flatMap((entry, index) => {
    const where = `command ${String(index + 1)} \`${entry.command}\``
    const same = recorded.filter((event) => commandsMatch(entry.command, event.command))
    if (same.length === 0) {
      return [`${where} has no recorded command event`]
    }
    if (same.some((event) => event.exitCode === entry.exitCode)) {
      return []
    }
    const codes = [...new Set(same.map((event) => event.exitCode))].join(', ')
    return [
      `${where} reports exit code ${String(entry.exitCode)}, but the recorded exit code is ${codes}`
    ]
  })
}

/** Without both SHAs the range the change set names is unknown, so nothing about it can be judged. */
function shaReasons(evidence: RunEvidence): string[] {
  const reasons: string[] = []
  if (evidence.baseSha === '') {
    reasons.push('no base SHA was recorded when the run was dispatched')
  }
  if (evidence.resultSha === '') {
    reasons.push('no result SHA could be read, so the change set is unknown')
  }
  return reasons
}

/**
 * The change scope the design requires (design §2.3, §8-2 ①②): a task not declared read-only has to
 * leave evidence of work, it cannot be documentation alone, and an empty tree is no evidence at all.
 * A read-only task is never judged on its changes. An unreadable change set is refused, and so is an
 * unreadable read-only declaration: `readonly` is then the honest `false` default, which would ask a
 * read-only task to show work it was never meant to do.
 */
function changeScopeReasons(evidence: RunEvidence): string[] {
  if (evidence.readonlyUnreadable) {
    return ["the task's read-only declaration could not be read, so the change scope is unknown"]
  }
  if (evidence.readonly) {
    return []
  }
  if (evidence.changedFilesUnreadable) {
    return ['the change set could not be read']
  }
  const { changedFiles } = evidence
  if (changedFiles.length === 0) {
    return ['the run changed nothing']
  }
  return changedFiles.every(isDocumentation)
    ? [`the only changes are documentation (${preview(changedFiles)})`]
    : []
}

/** Whether one path is on the documentation list, read from the path alone. */
function isDocumentation(path: string): boolean {
  return DEFAULT_DOC_ONLY.some((pattern) => pattern.test(path))
}

/** The first few paths of a change set, so a card can show the reason on one line. */
function preview(paths: string[]): string {
  const shown = paths.slice(0, 3).join(', ')
  return paths.length > 3 ? `${shown} and ${String(paths.length - 3)} more` : shown
}

/**
 * Whether the independent acceptance may let the run count (design §2.3): it concluded `accept`,
 * it covers every criterion the dispatch declared, every criterion it reports is met and cites a
 * `command` event of this run. With nothing required there is nothing to cover, so the run passes
 * and the reasons say why — the acceptance is still read, it just had no list to satisfy.
 */
export function validateAcceptance(
  conclusion: AcceptanceConclusion | null,
  required: string[],
  evidence: RunEvidence
): { accepted: boolean; reasons: string[] } {
  if (conclusion === null) {
    return { accepted: false, reasons: ['the independent acceptance left no conclusion'] }
  }
  if (conclusion.verdict !== 'accept') {
    return {
      accepted: false,
      reasons: [`the acceptance concluded \`${conclusion.verdict}\`, not \`accept\``]
    }
  }
  const events = new Set(evidence.commandEvents.map((event) => event.id))
  const reasons = [
    ...coverageReasons(conclusion.criteria, required),
    ...criterionReasons(conclusion.criteria, events)
  ]
  if (reasons.length > 0) {
    return { accepted: false, reasons }
  }
  return { accepted: true, reasons: required.length === 0 ? ['no criteria were required'] : [] }
}

/** Every criterion the dispatch declared must appear in the conclusion; one missing is enough. */
function coverageReasons(criteria: AcceptanceConclusion['criteria'], required: string[]): string[] {
  return required
    .filter((name) => !criteria.some((entry) => entry.criterion === name))
    .map((name) => `the acceptance does not cover the required criterion \`${name}\``)
}

/**
 * Every criterion the conclusion reports — required or not — must be met and must cite a `command`
 * event of this run. A conclusion that lists a criterion it did not meet is contradicting its own
 * `accept`, and an `evidenceRef` from another run is not evidence for this one.
 */
function criterionReasons(
  criteria: AcceptanceConclusion['criteria'],
  events: ReadonlySet<string>
): string[] {
  return criteria.flatMap(({ criterion, met, evidenceRef }) => {
    const reasons: string[] = []
    if (!met) {
      reasons.push(`the acceptance did not meet the criterion \`${criterion}\``)
    }
    if (evidenceRef === null) {
      reasons.push(`the criterion \`${criterion}\` cites no command event`)
    } else if (!events.has(evidenceRef)) {
      reasons.push(
        `the criterion \`${criterion}\` cites \`${evidenceRef}\`, which is not a command event of this run`
      )
    }
    return reasons
  })
}
