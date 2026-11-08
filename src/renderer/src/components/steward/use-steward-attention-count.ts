import { useEffect, useRef, useState } from 'react'
import { CHANGE_DEBOUNCE_MS, readStewardLedger } from './steward-ledger-read'
import { countPending } from './steward-view-types'
import { buildStewardDecisionNotification, collectStewardDecisions } from './steward-notify'

/**
 * The steward's attention count — and the only place the steward pushes a system notification.
 *
 * It is mounted by `StewardAttentionBridge` in `AppBackgroundServices`, not by the sidebar: the
 * sidebar unmounts its navigation when collapsed, so a listener living there would go dark with it.
 * The bridge outlives every surface, which is what makes this the steward's always-on listener: it
 * re-reads the ledger on `steward:changed` (trailing-edge debounce, like the view) and counts with
 * `countPending`'s decisions, so badge and list can never disagree (R15).
 *
 * The notification is bound to the same read for a reason: "a decision just appeared" is a fact
 * about the ledger, not about which screen is open. Two rules keep it from becoming noise:
 *  - the first read only seeds the seen set, so decisions that already waited before this window
 *    started are never announced as news;
 *  - every announced decision is remembered by its ledger key, so a later read — including another
 *    window's write pushing the same decision again — stays silent.
 *
 * `null` means "not read yet": the badge stays hidden rather than showing a zero it cannot prove.
 */
export function useStewardAttentionCount(): number | null {
  const [count, setCount] = useState<number | null>(null)
  const seenKeysRef = useRef<ReadonlySet<string> | null>(null)
  const mountedRef = useRef(true)
  const requestRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    mountedRef.current = true
    const steward = stewardApi()
    if (!steward) {
      return () => {
        mountedRef.current = false
      }
    }
    const notifications = notificationsApi()

    const apply = async (): Promise<void> => {
      const request = requestRef.current + 1
      requestRef.current = request
      const result = await readStewardLedger()
      // A slow earlier read must not overwrite what a later one already established, and a refused
      // read is not an empty ledger: keep the number and the seen set as they were.
      if (!mountedRef.current || request !== requestRef.current || !result.ok) {
        return
      }
      // R15, literally: the badge is `countPending` over the same rows the decisions pane lists.
      // Those rows are the uncapped pending read (§2.1), never the display window: `needs-human` is
      // terminal, so a decision older than the window is still waiting and must still be counted.
      // `collectStewardDecisions` below only supplies notification identity and "Newest".
      const pendingCount = countPending(result.data.pendingRuns, result.data.pendingProjectEvents)
      const decisions = collectStewardDecisions(
        result.data.projects,
        result.data.pendingRuns,
        result.data.pendingProjectEvents
      )
      setCount(pendingCount)
      const seen = seenKeysRef.current
      seenKeysRef.current = new Set(decisions.map((decision) => decision.key))
      if (seen === null) {
        return
      }
      const fresh = decisions.filter((decision) => !seen.has(decision.key))
      if (fresh.length === 0) {
        return
      }
      const notice = buildStewardDecisionNotification(fresh, pendingCount)
      const newest = fresh[0]
      if (notice === null || newest === undefined || !notifications) {
        return
      }
      // The decision's own key is the identity: main replaces the previous banner of the same
      // decision instead of stacking copies, and a repeat is dropped there too.
      void Promise.resolve(
        notifications.dispatch({
          source: 'steward-decision',
          notificationId: newest.key,
          attentionKey: newest.key,
          stewardNotice: notice
        })
      ).catch(() => {
        // A rejected dispatch must not swallow the blocker with it: unmark the key, so the next read
        // treats the decision as fresh and tries again. Whatever a racing later `apply` writes, it
        // only ever *adds* keys — deleting from a copy cannot strand one that still waits; the
        // worst case is one extra round of debounce before the retry.
        const seen = seenKeysRef.current
        if (seen === null) {
          return
        }
        const next = new Set(seen)
        next.delete(newest.key)
        seenKeysRef.current = next
      })
    }

    void apply()
    const unsubscribe = steward.onChanged(() => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        void apply()
      }, CHANGE_DEBOUNCE_MS)
    })

    return () => {
      mountedRef.current = false
      unsubscribe()
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  return count
}

/**
 * The resident bridge renders in tests and in the web shell without a preload bridge, and a missing
 * bridge must read as "no count", never as a crash in the background services.
 */
function stewardApi(): Window['api']['steward'] | undefined {
  return windowApi()?.steward
}

function notificationsApi(): Window['api']['notifications'] | undefined {
  return windowApi()?.notifications
}

function windowApi(): Window['api'] | undefined {
  return (window as unknown as { api?: Window['api'] }).api
}
