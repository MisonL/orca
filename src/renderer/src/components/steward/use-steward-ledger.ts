import { useCallback, useEffect, useRef, useState } from 'react'
import type { StewardChangedPayload } from '../../../../shared/steward-view-types'
import {
  CHANGE_DEBOUNCE_MS,
  readStewardLedger,
  type StewardLedgerData
} from './steward-ledger-read'
import type { StewardViewErrorCode } from './steward-view-types'

export type StewardLedger = StewardLedgerData & {
  /** True only until the first read settles; later refreshes keep the old rows on screen. */
  loading: boolean
  error: { code: StewardViewErrorCode } | null
  /** The ledger knows at least one project; false is the genuine empty state, never a failure. */
  hasData: boolean
  /** A read is in flight right now, first one included; `loading` is only the skeleton gate. */
  refreshing: boolean
  refresh: () => void
  /**
   * Runs after every settled read — success or failure — with the change that triggered it (null
   * for the first read and for a manual refresh). A listener must tolerate a failed read: the
   * snapshot then keeps the previous rows and carries an error.
   */
  subscribe: (listener: (change: StewardChangedPayload | null) => void) => () => void
}

type LedgerSnapshot = StewardLedgerData & {
  loading: boolean
  error: { code: StewardViewErrorCode } | null
}

const INITIAL_SNAPSHOT: LedgerSnapshot = {
  projects: [],
  projectEvents: {},
  runs: [],
  // §2.1: the pending copies start empty like the window does — "not read yet", not "nothing waits".
  pendingRuns: [],
  pendingProjectEvents: {},
  // R11B-9: the task view's rows ride the same cycle; "empty and not failed" until the first read.
  tasks: [],
  tasksFailed: false,
  outcomes: {},
  outcomesFailed: false,
  // §5.4: the timers ride the same cycle; "empty and not failed" until the first read answers.
  schedules: [],
  schedulesFailed: false,
  unpricedEndedRuns: 0,
  // §9: no basis until a judging host records one; the briefing then says nothing about it.
  budgetBasis: null,
  loading: true,
  error: null
}

/**
 * One ledger read for the whole view: projects, every project's recent events and the sessions.
 * The view never polls — a `steward:changed` push schedules one read 300ms after the last change.
 */
export function useStewardLedger(): StewardLedger {
  const [snapshot, setSnapshot] = useState<LedgerSnapshot>(INITIAL_SNAPSHOT)
  const [refreshing, setRefreshing] = useState(false)
  const mountedRef = useRef(true)
  const requestRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const changedRef = useRef<StewardChangedPayload | null>(null)
  const listenersRef = useRef(new Set<(change: StewardChangedPayload | null) => void>())

  const load = useCallback(async () => {
    const request = requestRef.current + 1
    requestRef.current = request
    const change = changedRef.current
    setRefreshing(true)
    const result = await readStewardLedger()
    // Why: a slow earlier read must not overwrite the rows a later one already produced.
    if (!mountedRef.current || request !== requestRef.current) {
      return
    }
    if (!result.ok) {
      // Keep the last good rows: a failed refresh is a banner, not an empty ledger.
      setSnapshot((current) => ({ ...current, loading: false, error: { code: result.code } }))
    } else {
      setSnapshot({ ...result.data, loading: false, error: null })
    }
    setRefreshing(false)
    // Subscribers hear about failures too, so a pane can retry or explain instead of going quiet.
    for (const listener of listenersRef.current) {
      listener(change)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
    }
  }, [load])

  useEffect(() => {
    const unsubscribe = window.api.steward.onChanged((payload) => {
      changedRef.current = payload
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        void load()
      }, CHANGE_DEBOUNCE_MS)
    })
    return () => {
      unsubscribe()
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [load])

  const refresh = useCallback(() => {
    changedRef.current = null
    void load()
  }, [load])

  const subscribe = useCallback(
    (listener: (change: StewardChangedPayload | null) => void): (() => void) => {
      listenersRef.current.add(listener)
      return () => {
        listenersRef.current.delete(listener)
      }
    },
    []
  )

  return {
    ...snapshot,
    hasData: snapshot.projects.length > 0,
    refreshing,
    refresh,
    subscribe
  }
}
