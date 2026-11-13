/**
 * The copy that explains a refused answer (design §7.5): one sentence per code, because "the ledger
 * is closed", "this decision is gone", "no steward is running" and "the steward said no" each call
 * for a different next step. Main returns only a code, so the words live on this side.
 */
import type { StewardErrorCode } from '../../../../shared/steward-view-types'
import { translate } from '@/i18n/i18n'

/** A view failure: a ledger refusal code, or a rejected IPC call with no code. */
export type StewardViewErrorCode = StewardErrorCode | 'steward_read_failed'

export function answerFailureMessage(code: StewardViewErrorCode): string {
  if (code === 'steward_ledger_unavailable') {
    return translate(
      'auto.components.steward.steward.decisions.pane.ledgerClosed',
      'The ledger is not open on this machine, so nothing was recorded.'
    )
  }
  if (code === 'steward_run_not_found' || code === 'steward_event_not_found') {
    return translate(
      'auto.components.steward.steward.decisions.pane.decisionGone',
      'The ledger no longer holds this decision, so nothing was recorded.'
    )
  }
  if (code === 'steward_router_unavailable') {
    return translate(
      'auto.components.steward.steward.decisions.pane.routerUnavailable',
      'The steward is not running, so this answer was not recorded.'
    )
  }
  if (code === 'steward_action_refused') {
    return translate(
      'auto.components.steward.steward.decisions.pane.actionRefused',
      'The steward did not accept this answer, so nothing was recorded.'
    )
  }
  if (code === 'steward_invalid_input') {
    return translate(
      'auto.components.steward.steward.decisions.pane.invalidInput',
      'That answer could not be read, so nothing was recorded.'
    )
  }
  if (code === 'steward_project_not_found') {
    return translate(
      'auto.components.steward.steward.decisions.pane.projectGone',
      'The ledger no longer knows this project, so nothing was recorded.'
    )
  }
  return translate(
    'auto.components.steward.steward.decisions.pane.answerFailed',
    'The answer could not be recorded.'
  )
}
