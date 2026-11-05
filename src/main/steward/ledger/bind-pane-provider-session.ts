import { getPtyIdForPaneKey } from '../../ipc/pty/pane/key-state'
import { getLedger } from './ledger-singleton'

/**
 * What a hook listener knows about the pane whose provider session it just saw. A structural subset
 * of the agent-hook event, so the listener can pass its own fields without adapting them.
 */
export type PaneProviderSessionFacts = {
  paneKey: string
  /** The session the hook named (`session_id`), or null/absent when the event carried none. */
  providerSession: { id: string } | null | undefined
  /** Stamped for a remote (SSH/paired) execution host; those launches are not in this ledger. */
  connectionId?: string | null
  /** Set when the hook came from a subagent: its id names the parent's session, not a new one. */
  toolAgentId?: string | null
}

/**
 * Pane/session pairs that are already bound. An agent reports its session on every hook, so without
 * this memo an idle pane would run a ledger query per status event. Only a successful bind is
 * remembered (see `bindPaneProviderSession`): a miss has to stay retryable.
 */
const attempted = new Set<string>()
/** Bound the memo: one entry per bound session is the steady state, not per event. */
const ATTEMPTED_LIMIT = 512

/**
 * Attach the provider session id a hook reported to the run that owns the pane's terminal.
 *
 * The ledger records a launch before its agent has a session, so `providerSessionId` starts null and
 * recovery could only ever restart the same cwd as a fresh, empty session (final review P0-2). This
 * is the write that closes that gap: the first hook naming the pane's session binds it, and every
 * later boot can resume that session instead.
 *
 * Why the hook and not the spawn: Orca does not mint Claude's session id. Claude's own SessionStart
 * hook reports it, exactly as Orca's sleeping-agent resume already relies on, and taking it from
 * there leaves the launch argv untouched (injecting `--session-id` would fight a user's own resume).
 *
 * Boundaries, in order — each one is a case where binding would be wrong rather than merely useless:
 * - A remote session belongs to another host's ledger, which this process never opens.
 * - A subagent hook restates its parent's session; it says nothing new about the pane.
 * - A pane with no PTY recorded was never a run of ours (shells are not runs).
 * - Only a run whose session is still null is bound: a bound session is the run's identity, and
 *   rewriting it would point recovery at somebody else's conversation.
 *
 * Never throws: this runs inside the hook listener, where a ledger failure must not affect status
 * routing, titles or the renderer.
 */
export function bindPaneProviderSession(facts: PaneProviderSessionFacts): void {
  try {
    const sessionId = facts.providerSession?.id
    if (!sessionId || facts.connectionId || facts.toolAgentId) {
      return
    }
    const key = `${facts.paneKey}\u0000${sessionId}`
    if (attempted.has(key)) {
      return
    }
    const ptyId = getPtyIdForPaneKey(facts.paneKey)
    if (!ptyId) {
      return
    }
    const ledger = getLedger()
    if (!ledger) {
      return
    }
    let bound = false
    for (const run of ledger.listOpenRuns()) {
      if (run.ptyId === ptyId && run.providerSessionId === null) {
        ledger.bindProviderSession(run.id, sessionId)
        bound = true
      }
    }
    // Remember only a binding that happened. A miss is not an answer: the run may be recorded a
    // moment later (or the pane may belong to a session the ledger will only start tracking next),
    // and memoizing the miss would drop that session for the rest of the process — the P0-2 gap,
    // quietly reintroduced. Every later hook of the same pane and session retries instead, which is
    // one query against a run list that is empty or short.
    if (bound) {
      if (attempted.size >= ATTEMPTED_LIMIT) {
        attempted.clear()
      }
      attempted.add(key)
    }
  } catch (error) {
    // Losing the bind costs this session its resume and costs the user nothing else: the next boot
    // still finds the run and restarts it in the same cwd, which is what happened before this existed.
    console.error(
      `[steward] could not bind the provider session of pane ${facts.paneKey} to its run:`,
      error
    )
  }
}

/** Test-only: forget which pane/session pairs are bound, so a test starts from an empty memo. */
export function resetPaneProviderSessionBindingsForTests(): void {
  attempted.clear()
}
