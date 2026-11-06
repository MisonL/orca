import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  StewardChangedPayload,
  StewardProjectEventView,
  StewardProjectView,
  StewardRunView
} from '../../../../shared/steward-view-types'
import type { StewardViewErrorCode } from './steward-view-types'

/** Sessions the ledger pane lists; the whole M2 ledger fits in one read at this size. */
const RUNS_LIMIT = 200
/** Enough project events per project to show the latest launch failure or note. */
const PROJECT_EVENTS_LIMIT = 20
/** Trailing edge: a burst of ledger writes collapses into one read. */
const CHANGE_DEBOUNCE_MS = 300

type LedgerData = {
  projects: StewardProjectView[]
  projectEvents: Record<string, StewardProjectEventView[]>
  runs: StewardRunView[]
}

type LedgerSnapshot = LedgerData & {
  /** True only until the first read settles; later refreshes keep the old rows on screen. */
  loading: boolean
  error: { code: StewardViewErrorCode } | null
}

export type StewardLedger = LedgerSnapshot & {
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

type LedgerRead = { ok: true; data: LedgerData } | { ok: false; code: StewardViewErrorCode }

const INITIAL_SNAPSHOT: LedgerSnapshot = {
  projects: [],
  projectEvents: {},
  runs: [],
  loading: true,
  error: null
}

async function readLedger(): Promise<LedgerRead> {
  try {
    const projectsResult = await window.api.steward.listProjects()
    if ('error' in projectsResult) {
      return { ok: false, code: projectsResult.error.code }
    }
    const projects = projectsResult.projects
    const [runsResult, ...eventResults] = await Promise.all([
      window.api.steward.listRuns({ limit: RUNS_LIMIT }),
      ...projects.map((project) =>
        window.api.steward.listProjectEvents({
          projectId: project.id,
          limit: PROJECT_EVENTS_LIMIT
        })
      )
    ])
    if ('error' in runsResult) {
      return { ok: false, code: runsResult.error.code }
    }
    const projectEvents: Record<string, StewardProjectEventView[]> = {}
    for (const [index, project] of projects.entries()) {
      const eventsResult = eventResults[index]
      if (!eventsResult) {
        return { ok: false, code: 'steward_read_failed' }
      }
      if ('error' in eventsResult) {
        return { ok: false, code: eventsResult.error.code }
      }
      projectEvents[project.id] = eventsResult.events
    }
    return { ok: true, data: { projects, projectEvents, runs: runsResult.runs } }
  } catch {
    return { ok: false, code: 'steward_read_failed' }
  }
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
    const result = await readLedger()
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
