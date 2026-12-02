/**
 * WeCom's write-back budget (M4 §5.3): replies and active pushes share **30 messages per minute and
 * 1,000 per hour in one conversation**. The platform enforces it; this local gate makes the refusal
 * deterministic and visible instead of a platform error after the fact. It counts attempts, not
 * successes — a refused request still spent the platform's attention.
 *
 * State is in memory per adapter instance: a restart forgets recent sends, and the platform remains
 * the authority. The gate never delays or queues a message; over budget is an error the caller logs.
 */
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const PER_MINUTE = 30
const PER_HOUR = 1_000

export type WecomSendGate = {
  /** Record the attempt when allowed; false means this chat is over budget right now. */
  allow(chatId: string, at: number): boolean
}

export function createWecomSendGate(): WecomSendGate {
  const sent = new Map<string, number[]>()
  return {
    allow(chatId, at) {
      const recent = (sent.get(chatId) ?? []).filter((stamp) => stamp > at - HOUR_MS)
      const inMinute = recent.filter((stamp) => stamp > at - MINUTE_MS).length
      if (inMinute >= PER_MINUTE || recent.length >= PER_HOUR) {
        // Keep the pruned history: the refusals do not grow the array without bound.
        sent.set(chatId, recent)
        return false
      }
      recent.push(at)
      sent.set(chatId, recent)
      return true
    }
  }
}
