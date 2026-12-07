/**
 * The wording a row's state gets, in this window's language (design §10).
 *
 * Derived here rather than read off the wire: a paired host sends its own `label` — protocol copy
 * baked into the host's build — and rendering it verbatim is how one machine's Chinese placeholder
 * text leaked into another window's English UI (the 第八十二批 review). The wire label stays the
 * fallback for a state this build cannot name, so a host newer than this client remains readable.
 */
import { translate } from '@/i18n/i18n'
import type { OutcomeState } from '../../../../shared/steward-outcome-projection'
import type { StewardRemoteOutcome } from '../../../../shared/steward-remote-types'

// The membership set for the guard. `outcomeStateLabel`'s switch is what keeps it in step with
// `OutcomeState`: a state added to the union without a case stops type-checking there.
const OUTCOME_STATES: ReadonlySet<string> = new Set<string>([
  'accepted',
  'awaiting-review',
  'running',
  'retrying',
  'abandoned'
] satisfies OutcomeState[])

function isOutcomeState(value: string): value is OutcomeState {
  return OUTCOME_STATES.has(value)
}

export function outcomeStateLabel(state: OutcomeState): string {
  switch (state) {
    case 'accepted':
      return translate('auto.components.steward.outcomes.accepted', 'Accepted')
    case 'awaiting-review':
      return translate('auto.components.steward.outcomes.awaitingReview', 'Awaiting your review')
    case 'running':
      return translate('auto.components.steward.outcomes.running', 'Running')
    case 'retrying':
      return translate('auto.components.steward.outcomes.retrying', 'Retrying')
    case 'abandoned':
      return translate('auto.components.steward.outcomes.abandoned', 'Abandoned')
  }
}

/** A remote outcome row's label: worded locally for the states this build knows, wire label otherwise. */
export function remoteOutcomeLabel(
  row: Pick<StewardRemoteOutcome, 'kind' | 'state' | 'label'>
): string {
  if (row.kind === 'card') {
    if (row.state === 'pending') {
      return translate(
        'auto.components.steward.steward.remote.cardPending',
        'Waiting for your answer'
      )
    }
    if (row.state === 'handled') {
      return translate('auto.components.steward.steward.remote.cardHandled', 'Answered card')
    }
    return row.label
  }
  return isOutcomeState(row.state) ? outcomeStateLabel(row.state) : row.label
}
