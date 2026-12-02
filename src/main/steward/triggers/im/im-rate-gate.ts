/**
 * The per-chat inbound share (M4 §5.3 #4): after five events in one minute, a chat's extra messages
 * are recorded as `rate-limited` instead of burning the budget. The gate is in memory: a restart
 * already tears the connection down, and losing one minute of counters is not worth a ledger table.
 */
import { IM_CHAT_EVENTS_PER_MINUTE } from '../admission'

const WINDOW_MS = 60_000

export type ImChatRateGate = {
  /** Record one event when the chat is under its share; `false` means this one must be skipped. */
  allow(chatKey: string, at: number): boolean
  reset(): void
}

export function createImChatRateGate(limit = IM_CHAT_EVENTS_PER_MINUTE): ImChatRateGate {
  const hits = new Map<string, number[]>()
  return {
    allow(chatKey, at) {
      const recent = (hits.get(chatKey) ?? []).filter((stamp) => at - stamp < WINDOW_MS)
      if (recent.length >= limit) {
        hits.set(chatKey, recent)
        return false
      }
      recent.push(at)
      hits.set(chatKey, recent)
      return true
    },
    reset() {
      hits.clear()
    }
  }
}
