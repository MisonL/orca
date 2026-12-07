/**
 * The data half of the remote pane (§6.4): read the four projections, re-read when the other
 * instance says its ledger changed, and fall back to the clock when it cannot.
 *
 * The feed is preferred but never assumed: a host too old to serve `steward.subscribeChanges`
 * answers an error frame, and a build without the runtime transport throws before any frame arrives.
 * Both land in `onUnavailable`, and the pane polls — it must work against either kind of host. A
 * heartbeat reads anyway, so a change frame that never arrives (a half-open socket, a missed emit)
 * bounds how stale the pane can get instead of freezing it.
 *
 * Reads are coalesced: one router decision writes several ledger events, and each is a frame, so a
 * read already in flight absorbs the ones that arrive while it runs and re-reads once afterwards.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  StewardRemoteDecision,
  StewardRemoteOutcome,
  StewardRemoteProject,
  StewardRemoteSummary
} from '../../../../shared/steward-remote-types'
import type { StewardRemoteFailureReason } from '../../../../shared/steward-view-types'
import {
  isRemoteDecision,
  isRemoteOutcome,
  isRemoteProject,
  mergeRemoteRows,
  narrowRemoteRows,
  narrowRemoteSummary
} from './steward-remote-model'
import { subscribeStewardChanges } from './steward-remote-changes'

/** The polling period used when the host has no change feed; also the pause line's clock. */
export const REMOTE_POLL_MS = 5_000
/** A missed change frame must not leave the pane frozen; this bounds how stale it can be. */
export const REMOTE_HEARTBEAT_MS = 60_000

export type RemoteStewardSnapshot = {
  summary: StewardRemoteSummary | null
  projects: StewardRemoteProject[]
  decisions: StewardRemoteDecision[]
  outcomes: StewardRemoteOutcome[]
}

const EMPTY: RemoteStewardSnapshot = { summary: null, projects: [], decisions: [], outcomes: [] }

export type RemoteStewardState = {
  snapshot: RemoteStewardSnapshot
  failure: StewardRemoteFailureReason | null
  loaded: boolean
  /** This machine's clock at the last read; §8.2's pause line is judged against it. */
  now: number
  /** Read again now (after an answer, a change frame, or the heartbeat). */
  reload: () => void
  /** The host confirmed an answer for this card: show it answered without waiting for a read. */
  markAnswered: (targetId: string) => void
}

export function useRemoteSteward(environmentId: string): RemoteStewardState {
  const [snapshot, setSnapshot] = useState<RemoteStewardSnapshot>(EMPTY)
  const [failure, setFailure] = useState<StewardRemoteFailureReason | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const generation = useRef(0)
  const epoch = useRef(0)
  const loading = useRef(false)
  const again = useRef(false)
  // Written during render on purpose: the closures below outlive a source switch (an answer's
  // success callback, a change frame), and must compare against the source that is live *now* —
  // not the one their render captured. Effects run too late to close that window.
  const environmentIdRef = useRef(environmentId)
  environmentIdRef.current = environmentId

  const load = useCallback(async (): Promise<void> => {
    const mine = ++generation.current
    const read = (
      method:
        | 'steward.read.summary'
        | 'steward.read.projects'
        | 'steward.read.decisions'
        | 'steward.read.outcomes'
    ): Promise<unknown> =>
      window.api.steward.remoteRead({ environmentId, method }).then((answer) => {
        return answer.reachable ? answer.result : answer.reason
      })
    try {
      const [summary, projects, decisions, outcomes] = await Promise.all([
        read('steward.read.summary'),
        read('steward.read.projects'),
        read('steward.read.decisions'),
        read('steward.read.outcomes')
      ])
      if (mine !== generation.current) {
        return
      }
      setNow(Date.now())
      const reason = [summary, projects, decisions, outcomes].find(
        (value): value is StewardRemoteFailureReason => typeof value === 'string'
      )
      setLoaded(true)
      if (reason !== undefined) {
        setFailure(reason)
        return
      }
      const narrowedSummary = narrowRemoteSummary(summary)
      const projectRows = narrowRemoteRows(projects, isRemoteProject)
      const decisionRows = narrowRemoteRows(decisions, isRemoteDecision)
      const outcomeRows = narrowRemoteRows(outcomes, isRemoteOutcome)
      if (
        narrowedSummary === null ||
        projectRows === null ||
        decisionRows === null ||
        outcomeRows === null
      ) {
        // A window this build cannot parse is not a fresh window: the merge keeps rows a read did
        // not return, so publishing the half that parsed would hide the unreadable rows' stale
        // copies under an ok-looking pane. Say the answer was unreadable and keep the old window
        // behind the alert.
        setFailure('invalid-response')
        return
      }
      setFailure(null)
      setSnapshot((previous) => ({
        summary: narrowedSummary,
        projects: mergeRemoteRows(previous.projects, projectRows, (row) => row.projectRef),
        decisions: mergeRemoteRows(previous.decisions, decisionRows, (row) => row.decisionRef),
        outcomes: mergeRemoteRows(previous.outcomes, outcomeRows, (row) => row.ref)
      }))
    } catch {
      if (mine === generation.current) {
        setLoaded(true)
        setFailure('unreachable')
      }
    }
  }, [environmentId])

  const reload = useCallback((): void => {
    // A `reload` kept across a source switch (an answer's success callback, a change frame that
    // arrives between the switch and the new subscription) must not read at all: its `load` closes
    // over the old environment, and a read started after the switch owns the newest generation, so
    // nothing downstream would refuse it.
    if (environmentIdRef.current !== environmentId) {
      return
    }
    if (loading.current) {
      again.current = true
      return
    }
    loading.current = true
    // `generation` orders single reads; `epoch` names the environment. The in-flight read's
    // `finally` runs even after a source switch, and then `load` has already refused to publish
    // its result — but consuming the queued `again` here would start a new read with the stale
    // environment's closure on top of the new one's rows, which the pane would then show. Only
    // the live epoch may follow up.
    const mine = epoch.current
    void load().finally(() => {
      if (mine !== epoch.current) {
        return
      }
      loading.current = false
      if (again.current) {
        again.current = false
        reload()
      }
    })
  }, [environmentId, load])

  /**
   * Record an answer the host confirmed, without waiting for a read to report it.
   *
   * The projection's window puts unanswered cards first, so past its quota a just-answered card is
   * in none of the later reads — and the pane's merge keeps rows a read did not return, because a
   * transient truncation must not delete rows. That combination would leave a card on screen marked
   * still-waiting after the person answered it, with a button whose second click is refused. The
   * confirmed answer is the pane's own knowledge; it writes the state it proved.
   *
   * Only the state is written: the row's wording is derived from it in this window's language
   * (`remoteOutcomeLabel`), so the wire label is never displayed for a state the pane knows.
   */
  const markAnswered = useCallback(
    (targetId: string): void => {
      if (environmentIdRef.current !== environmentId) {
        return
      }
      setSnapshot((previous) => ({
        summary: previous.summary,
        projects: previous.projects,
        decisions: previous.decisions.map((row) =>
          row.targetId === targetId && row.stage === 'pending'
            ? { ...row, stage: 'applied' as const }
            : row
        ),
        outcomes: previous.outcomes.map((row) =>
          row.targetId === targetId && row.state === 'pending'
            ? { ...row, state: 'handled' as const }
            : row
        )
      }))
    },
    [environmentId]
  )

  // A source switch invalidates whatever was in flight for the previous environment, and the next
  // read starts with clean coalescing state.
  useEffect(() => {
    return () => {
      generation.current += 1
      epoch.current += 1
      loading.current = false
      again.current = false
      // The merge keeps rows a read did not return, so the previous host's rows would otherwise
      // stay under the new host's name with buttons that answer through the new environment.
      setSnapshot(EMPTY)
      setLoaded(false)
      setFailure(null)
    }
  }, [environmentId])

  useEffect(() => {
    let cancelled = false
    let stop: (() => void) | null = null
    let polling: ReturnType<typeof setInterval> | null = null
    const startPolling = (): void => {
      if (polling === null) {
        polling = setInterval(reload, REMOTE_POLL_MS)
      }
    }
    // Unsubscribing is an async IPC round trip, so a frame can still land after cleanup. Both
    // callbacks check `cancelled`: a late one must not read on a dead pane's behalf, and above all
    // must not start a poll timer nobody will ever clear.
    const onChange = (): void => {
      if (!cancelled) {
        reload()
      }
    }
    const onUnavailable = (): void => {
      if (cancelled) {
        return
      }
      startPolling()
    }
    void subscribeStewardChanges(environmentId, { onChange, onUnavailable }).then((unsubscribe) => {
      if (cancelled) {
        unsubscribe()
      } else {
        stop = unsubscribe
      }
    })
    const heartbeat = setInterval(reload, REMOTE_HEARTBEAT_MS)
    reload()
    return () => {
      cancelled = true
      if (polling !== null) {
        clearInterval(polling)
      }
      clearInterval(heartbeat)
      stop?.()
    }
  }, [environmentId, reload])

  // §8.2: a recorded pause's deadline is compared against this machine's clock, so the line must
  // fall off on its own — no change frame will ever announce that a deadline passed.
  const pausedUntil = snapshot.summary?.globalPausedUntil ?? null
  useEffect(() => {
    if (pausedUntil === null) {
      return
    }
    const timer = setInterval(() => {
      const reading = Date.now()
      setNow(reading)
      if (reading >= pausedUntil) {
        clearInterval(timer)
      }
    }, REMOTE_POLL_MS)
    return () => clearInterval(timer)
  }, [pausedUntil])

  return { snapshot, failure, loaded, now, reload, markAnswered }
}
