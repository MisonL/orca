/**
 * The words the detail's history section shows for one timeline entry.
 *
 * A `launch-failed` payload carries `{reason, cause}`; the cause is translated by the same switch
 * that words up `run.exit`, and an unknown reason is shown verbatim rather than guessed. The raw
 * JSON keys never reach the screen.
 */
import type {
  StewardPermissionLevel,
  StewardProjectEventKind,
  StewardProjectEventView
} from '../../../../shared/steward-view-types'
import type { TerminalExitCause } from '../../../../shared/terminal/pty/lifecycle/terminal-exit-cause'
import type { StewardTimelineEntry } from './steward-ledger-model'
import {
  exitCauseLabel,
  exitReasonLabel,
  formatLedgerRunAnchor,
  formatLedgerTime,
  permissionLevelLabel
} from './steward-ledger-model'
import { translate } from '@/i18n/i18n'

function parsePayload(payload: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(payload)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function permissionLevelOf(value: unknown): StewardPermissionLevel | null {
  return value === 'restricted' || value === 'standard' || value === 'full' ? value : null
}

/**
 * §9's reclaimed reservation in words: the money that stayed counted, and the day it belongs to.
 * `null` for a payload this build cannot read, so the caller shows the raw column rather than a
 * half-sentence.
 */
function reclaimedReservationDetail(payload: Record<string, unknown>): string | null {
  const estimatedUsd = payload['estimatedUsd']
  const dayKey = payload['dayKey']
  const scope = payload['scope']
  if (typeof estimatedUsd !== 'number' || typeof dayKey !== 'string') {
    return null
  }
  const where = scope === 'project' ? 'project' : 'account'
  return `$${estimatedUsd.toFixed(2)} · ${where} · ${dayKey}`
}

/** Narrow a payload's `cause` back to the projection shape; anything else is not evidence. */
function parseExitCause(value: unknown): TerminalExitCause | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  if (record['kind'] === 'operator_close') {
    return { kind: 'operator_close' }
  }
  if (record['kind'] === 'signaled') {
    return typeof record['signal'] === 'number'
      ? { kind: 'signaled', signal: record['signal'] }
      : null
  }
  if (record['kind'] === 'exited') {
    return typeof record['exitCode'] === 'number'
      ? { kind: 'exited', exitCode: record['exitCode'] }
      : null
  }
  if (
    record['kind'] === 'unknown' &&
    (record['reason'] === 'stop_unverified' ||
      record['reason'] === 'host_status_unavailable' ||
      record['reason'] === 'cause_unreported')
  ) {
    return { kind: 'unknown', reason: record['reason'] }
  }
  return null
}

/**
 * §6.3's window-shape upgrade card: the payload's `detail` is a machine marker, not a sentence. Word
 * it from `{version, resume}` so a person reads what happened — and so a raw key never reaches the
 * screen. `null` for anything else, which keeps the watchdog's own `interrupted` details verbatim.
 */
function upgradeInterruptionDetail(payload: Record<string, unknown>): string | null {
  if (payload['detail'] !== 'interrupted-by-upgrade') {
    return null
  }
  const version = typeof payload['version'] === 'string' ? payload['version'] : null
  const resumed = payload['resume'] === true
  const answered = resumed
    ? translate(
        'auto.components.steward.steward.history.copy.upgradeInterruptedResumed',
        'Orca restarted for an update; this session continues from where it stopped'
      )
    : translate(
        'auto.components.steward.steward.history.copy.upgradeInterruptedRestarted',
        'Orca restarted for an update; this session had no saved conversation and starts over'
      )
  return version === null
    ? answered
    : translate(
        'auto.components.steward.steward.history.copy.upgradeInterruptedVersion',
        '{{value0}} (update {{value1}})',
        { value0: answered, value1: version }
      )
}

/**
 * The card a window-shape upgrade writes, worded for its own title — it must not borrow the
 * watchdog's "process state unknown", because the process was in fact continued. `null` for every
 * other `interrupted` event, so the watchdog's card keeps the title it always had.
 */
export function upgradeInterruptionTitle(event: {
  kind: StewardProjectEventKind
  payload: string
}): string | null {
  if (event.kind !== 'interrupted') {
    return null
  }
  const payload = parsePayload(event.payload)
  if (payload === null || payload['detail'] !== 'interrupted-by-upgrade') {
    return null
  }
  return payload['resume'] === true
    ? translate(
        'auto.components.steward.steward.history.copy.upgradeTitleResumed',
        'Continued after an update'
      )
    : translate(
        'auto.components.steward.steward.history.copy.upgradeTitleRestarted',
        'Restarted by an update'
      )
}

function launchFailureReasonLabel(reason: string): string {
  return reason === 'agent_session_exited_during_start'
    ? translate(
        'auto.components.steward.steward.history.copy.launchAgentStart',
        'The agent session exited during startup'
      )
    : reason
}

function launchFailureLabel(payload: string): string {
  const parsed = parsePayload(payload)
  if (parsed === null) {
    return payload
  }
  const reason = typeof parsed['reason'] === 'string' ? parsed['reason'] : ''
  const cause = parseExitCause(parsed['cause'])
  if (reason === '' && cause === null) {
    return payload
  }
  const parts: string[] = []
  if (reason !== '') {
    parts.push(launchFailureReasonLabel(reason))
  }
  if (cause !== null) {
    parts.push(exitCauseLabel(cause))
  }
  return parts.join(' · ')
}

function projectEventKindLabel(kind: StewardProjectEventKind): string {
  switch (kind) {
    case 'permission-changed':
      return translate(
        'auto.components.steward.steward.history.copy.eventPermissionChanged',
        'Permission changed'
      )
    case 'note':
      return translate('auto.components.steward.steward.history.copy.eventNote', 'Note')
    case 'launch-failed':
      return translate(
        'auto.components.steward.steward.history.copy.eventLaunchFailed',
        'Launch failed'
      )
    case 'decision-pending':
      return translate(
        'auto.components.steward.steward.history.copy.eventDecisionPending',
        'Needs your call'
      )
    case 'evidence-passed':
      return translate(
        'auto.components.steward.steward.history.copy.eventEvidencePassed',
        'Evidence passed'
      )
    case 'budget-stop':
      return translate(
        'auto.components.steward.steward.history.copy.eventBudgetStop',
        'Budget used up'
      )
    case 'stalled':
      return translate('auto.components.steward.steward.history.copy.eventStalled', 'No progress')
    case 'progress-stalled':
      return translate(
        'auto.components.steward.steward.history.copy.eventProgressStalled',
        'Commands failing'
      )
    case 'router-error':
      return translate(
        'auto.components.steward.steward.history.copy.eventRouterError',
        'Run failed'
      )
    case 'interrupted':
      return translate(
        'auto.components.steward.steward.history.copy.eventInterrupted',
        'Interrupted'
      )
    case 'admission-deferred':
      return translate(
        'auto.components.steward.steward.history.copy.eventAdmissionDeferred',
        'Queued'
      )
    case 'budget-reservation-reclaimed':
      return translate(
        'auto.components.steward.steward.history.copy.eventBudgetReclaimed',
        'Budget reservation reclaimed'
      )
  }
}

/**
 * Project payloads are non-sensitive by construction, so they are shown as the evidence they are —
 * the ledger's history section and the decisions pane share this one wording rather than each
 * keeping its own translation of `{reason, cause}`.
 */
export function projectEventDetail(event: StewardProjectEventView): string {
  const payload = parsePayload(event.payload)
  if (payload === null) {
    return event.payload
  }
  if (event.kind === 'note') {
    const text = payload['text']
    return typeof text === 'string' ? text : event.payload
  }
  if (event.kind === 'permission-changed') {
    const from = permissionLevelOf(payload['from'])
    const to = permissionLevelOf(payload['to'])
    return from !== null && to !== null
      ? `${permissionLevelLabel(from)} → ${permissionLevelLabel(to)}`
      : event.payload
  }
  if (event.kind === 'launch-failed') {
    return launchFailureLabel(event.payload)
  }
  if (event.kind === 'budget-reservation-reclaimed') {
    return reclaimedReservationDetail(payload) ?? event.payload
  }
  if (event.kind === 'interrupted') {
    return (
      upgradeInterruptionDetail(payload) ?? fallthroughProjectEventDetail(payload, event.payload)
    )
  }
  return fallthroughProjectEventDetail(payload, event.payload)
}

/** M3 cards cross IPC as `{detail}` only (the plan stays out), so the detail is the whole story. */
function fallthroughProjectEventDetail(payload: Record<string, unknown>, raw: string): string {
  const detail = payload['detail']
  return typeof detail === 'string' ? detail : raw
}

export function timelineEntryLabel(entry: StewardTimelineEntry): string {
  if (entry.source === 'project' && entry.projectEvent) {
    return projectEventKindLabel(entry.projectEvent.kind)
  }
  return entry.kind === 'run-ended'
    ? translate('auto.components.steward.steward.history.copy.runEnded', 'Session ended')
    : translate('auto.components.steward.steward.history.copy.runStarted', 'Session started')
}

export function timelineEntryDetail(entry: StewardTimelineEntry): string {
  if (entry.source === 'project' && entry.projectEvent) {
    return projectEventDetail(entry.projectEvent)
  }
  const run = entry.run
  if (!run) {
    return ''
  }
  return entry.kind === 'run-ended'
    ? `${formatLedgerRunAnchor(run)} · ${exitReasonLabel(run.exit)}`
    : `${formatLedgerRunAnchor(run)} · ${formatLedgerTime(run.startedAt)}`
}
