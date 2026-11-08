import { useEffect } from 'react'
import { useAppStore } from '@/store'
import { useStewardAttentionCount } from './use-steward-attention-count'

/**
 * The steward's always-on listener, as a service rather than a surface (§6.5, R21).
 *
 * The attention hook used to be mounted inside `StewardSidebarButton`, and the sidebar only mounts
 * its navigation while it is open — so folding the sidebar away unmounted the listener and the
 * steward went deaf to its own ledger. This bridge is mounted by `AppBackgroundServices`, which
 * outlives every consuming surface, and publishes the count into the store the badge reads. It
 * renders nothing: it is plumbing, not chrome.
 */
export function StewardAttentionBridge(): null {
  const count = useStewardAttentionCount()
  const setStewardAttentionCount = useAppStore((s) => s.setStewardAttentionCount)

  useEffect(() => {
    setStewardAttentionCount(count)
  }, [count, setStewardAttentionCount])

  return null
}
