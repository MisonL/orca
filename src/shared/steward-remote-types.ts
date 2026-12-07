/**
 * What a paired client may see of the steward (M4 design §6.4, C-M4-18).
 *
 * These types are deliberately not the desktop view types: RPC crosses a network, so the boundary is
 * an explicit whitelist of fields rather than a projection that happens to be complete today. A
 * field added to `StewardDecisionView` tomorrow stays inside the desktop unless someone adds it here
 * on purpose.
 *
 * Two identities never cross this boundary in raw form:
 *
 * 1. **`projectId` is a path.** `projectIdForWorktree` builds it as `project:<worktreeId>`, and a
 *    worktree id is `<repoId>::<absolute path>`. The remote side sees a random `projectRef` and
 *    every nested reference uses the same one.
 * 2. **`originKey` is enumerable.** A GitHub origin key names host/repo/PR, so even a digest of it
 *    can be brute-forced; the remote side sees a random `originRef`.
 *
 * `decisionId` is an autoincrement id — a counter is not a path and not an external identifier, but
 * it is still an internal key, so it too becomes a `decisionRef`. The one internal id that does cross
 * is the card's `targetId` (`event:<id>`): a human action must name the card it answers, and writing
 * the card's own internal id is exactly what the answer is keyed on.
 */

/** A `steward_remote_refs` reference (`'ref-' + 22 bytes base64url`). Opaque, random, stable. */
export type StewardRemoteRef = string

import type { StewardBudgetBasis } from './steward-run-list-view-types'
import type { StewardProjectEventKind } from './steward-view-types'

export type StewardRemoteSummary = {
  /** The cursor an incremental read passes back as `sinceAt` next time (§6.4, `updatedAt`). */
  ledgerMaxUpdatedAt: number
  projects: number
  openRuns: number
  pendingDecisions: number
  pendingCards: number
  /**
   * §9: ended runs whose budget settled (or will settle) at the estimate rather than at a priced
   * figure. Computed on the judging host by the same rule its own briefing uses, so the two cannot
   * disagree; the count names no run. Null means that host did not report one — a remote client says
   * nothing rather than quoting a zero it never counted.
   */
  unpricedEndedRuns: number | null
  /**
   * §9: how the judging host counts the day's budget, as that host recorded it in the ledger.
   * Null means nobody recorded one — a remote client makes no claim rather than guessing.
   */
  budgetBasis: StewardBudgetBasis | null
  /**
   * §8.2: when the judging host's global pause ends, as the ledger records it; null when none is
   * set. The value is raw — a client compares it against its own clock rather than trusting the
   * host to have filtered it.
   */
  globalPausedUntil: number | null
}

export type StewardRemoteProject = {
  projectRef: StewardRemoteRef
  /**
   * A path-free name for the project: the last segment of its worktree id, computed on the host so
   * no path-shaped string crosses (§6.4). Absent on a host that predates the field; a client then
   * falls back to `projectRef` rather than deriving anything from it.
   */
  displayName?: string
  kind: 'git' | 'folder'
  permissionLevel: 'restricted' | 'standard' | 'full'
  autoPaused: boolean
  createdAt: number
}

export type StewardRemoteDecision = {
  decisionRef: StewardRemoteRef
  projectRef: StewardRemoteRef
  /** The card a person answers, harmless to expose: an internal event id with no path in it. */
  targetId: string
  stage: 'pending' | 'applied'
  rule: string
  verdictKind: string
  /** The rule's own reason text. It is written by this build, never by a worker. */
  reason: string
  /** The external object this judgement was about, when it had one. */
  originRef: StewardRemoteRef | null
  at: number
}

export type StewardRemoteOutcome = {
  ref: string
  projectRef: StewardRemoteRef
  /** `run`/`task`/`card` — what the row is, kept as a plain discriminator, not an internal id. */
  kind: 'run' | 'task' | 'card'
  state: string
  /** A short label the client renders; never the worker's own text. */
  label: string
  at: number
  /**
   * Cards only: the card's own kind. It decides which answers the card offers, and the remote pane
   * reads that from the very table the desktop uses, so the two can never disagree. Absent on a
   * task/run row, and on a card delivered by a host that predates the field — such a card is shown
   * without buttons rather than with guessed ones.
   */
  cardKind?: StewardProjectEventKind
  /**
   * Cards only: the handle an answer names (`event:<id>`). Written by the host, never derived on the
   * client — the answer is keyed on this exact string.
   */
  targetId?: string
  /**
   * Cards only: whether the card names a run. `retry-once` needs one; the router refuses it on a
   * card without a run, so the pane must not offer it there.
   */
  hasRun?: boolean
}

export type StewardRemoteReadArg = {
  /** Only rows touched after this cursor. Omitted reads everything. */
  sinceAt?: number
  limit?: number
}

export type StewardRemoteReadResult<T> = {
  /** Pass back as `sinceAt` for the next incremental read. */
  ledgerMaxUpdatedAt: number
  rows: T[]
}

/** What a paired client may do through `steward.control` (M4 §8.2, C-M4-23). */
export type StewardRemoteControlArg =
  | { action: 'pause-project'; projectRef: StewardRemoteRef; until: number }
  | { action: 'resume-project'; projectRef: StewardRemoteRef }
  | { action: 'pause-global'; until: number }
  | { action: 'resume-global' }

/** The card answer as it crosses RPC: the same seven actions, refs instead of internal ids. */
export type StewardRemoteHumanActionArg = {
  action: string
  targetId: string
  feedback?: string
}

/**
 * One frame of `steward.subscribeChanges` (§6.4): the host's ledger changed, so a reader should read
 * again. It carries no rows — the subscription exists so the pane re-reads on the event instead of on
 * a clock, and every row still arrives through the four reads, where the whitelist above applies.
 */
export type StewardRemoteChange = {
  /** The part that changed; `all` is a change that spans parts (a global pause, most often). */
  scope: 'run' | 'project' | 'decision' | 'all'
  /** The one project the change belongs to, as the opaque ref — or null, never the raw path. */
  projectRef: StewardRemoteRef | null
}
