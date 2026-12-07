/**
 * What the desktop's remote steward channels answer (M4 §6.2/§6.4). Split from `steward-view-types`
 * for its line budget; re-exported there so the IPC and preload layers keep one import site.
 */

/**
 * Why a remote steward call produced no answer: unreachable, refused for lack of the paired grant, a
 * host with no steward, an environment this profile does not know, or an answer this build cannot
 * read (a malformed row or summary — a half-window must not pass as a fresh one). The view words
 * each one.
 */
export type StewardRemoteFailureReason =
  | 'unreachable'
  | 'forbidden'
  | 'no-steward'
  | 'unknown-environment'
  | 'invalid-response'

export type StewardRemoteReadResult =
  | { reachable: true; result: Record<string, unknown> }
  | { reachable: false; reason: StewardRemoteFailureReason }

/**
 * The forwarded card answer. `delivered: false` means the call never reached the instance; the view
 * offers a retry. Nothing is written to this machine's ledger — a remote card id means nothing here.
 */
export type StewardRemoteAnswerResult =
  | { ok: true }
  | { ok: false; code: string; delivered: boolean; reason?: StewardRemoteFailureReason }

/**
 * The forwarded control action (§8.2): the same delivery/refusal shape as an answer. A refusal is
 * the host's own answer (`forbidden` for a pairing without `steward-admin`, `steward_unavailable`
 * for a host with no steward); an undelivered call never reached the instance.
 */
export type StewardRemoteControlResult = StewardRemoteAnswerResult
