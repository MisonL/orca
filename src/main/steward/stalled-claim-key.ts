/**
 * The one spelling of the stalled-claim card's dedupe key, shared by its writer and its readers.
 *
 * The router writes one such card per stuck claim (`reconcile-unjudged.ts`), and the v9 transition
 * drain point has to recognise those claims wherever they live in the ledger — a copy of the format
 * in each place would drift the moment one of them changed.
 */
export const STALLED_CLAIM_KEY_PREFIX = 'stalled-claim:'

export function stalledClaimKey(decisionId: number): string {
  return `${STALLED_CLAIM_KEY_PREFIX}${String(decisionId)}`
}
