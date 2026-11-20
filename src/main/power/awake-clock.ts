import { subscribeSystemPowerLifecycle } from './system-power-lifecycle'

/**
 * The machine's awake clock (M4 §8.1 ruling, borrowed from the upstream bots' AwakeClock).
 *
 * Why a watchdog must not read the wall clock: a deadline that counts wall time expires the moment
 * a laptop wakes from a sleep long enough to outlast it. A run in flight through an eight-hour sleep
 * has "recorded nothing for eight hours", and a scan that believes that kills it for the machine's
 * sleep — work nobody judged, money already reserved, an escalation nobody caused.
 *
 * The clock keeps a list of the wall-clock intervals the process did not run in (sleep spans) and
 * answers one question: how many awake milliseconds lie between a wall timestamp and now. That
 * shape matters — an absolute "awake now" value compared against wall timestamps would, after the
 * first sleep, sit behind every new wall timestamp, so a just-written event would read as "silence
 * zero" for the rest of the process's life and the watchdog would never speak again (codex review,
 * 2026-11-20).
 *
 * Sleep spans come from two signals, because either may be the only one that sees a sleep:
 *
 *   - the system's suspend/resume events, where a publisher exists (the desktop window);
 *   - its own sampling. A sample gap past `AWAKE_CLOCK_SLEEP_GAP_MS` means the process did not run.
 *     The monotonic counter may count sleep (macOS and Windows Node clocks do) or not (Linux
 *     CLOCK_MONOTONIC); the wall-clock gap catches the second case as easily as the first.
 *
 * Spans from both signals merge, so a power event arriving after the sampler already recorded the
 * same sleep is subtracted once. The counter's gap is only trusted while the clock is being read or
 * beating: after `AWAKE_CLOCK_IDLE_MS` the wall gap is the only evidence (upstream's documented
 * limit, kept).
 */

/** How often the clock samples itself while in use, so a stretch with no samples means the process
 *  was not running (system sleep, or an App Nap-sized stall). */
export const AWAKE_CLOCK_HEARTBEAT_MS = 20_000

/** A sample gap this long means the process did not run in between. Sleeps shorter than this go
 *  unnoticed without a power event — and a minute of missed sleep cannot move a 120-minute verdict. */
export const AWAKE_CLOCK_SLEEP_GAP_MS = 3 * AWAKE_CLOCK_HEARTBEAT_MS

/** The heartbeat stops after this long without a read. It outlasts the agent startup ceiling, and
 *  the router reads every minute only while the ledger is open. */
export const AWAKE_CLOCK_IDLE_MS = 15 * 60_000

/** How long the machine must stay awake after a wake before scheduled work starts. A dark wake
 *  (macOS maintenance or Power Nap) lasts seconds, so work never starts inside one only to be
 *  frozen when the machine sleeps again. */
export const WAKE_SETTLE_MS = 2 * 60_000

/** Uninterrupted running while still marked suspended after which a resume event was evidently
 *  lost. Dark wakes run for seconds, so this never ends a real suspension early. */
const LOST_RESUME_MS = 2 * 60_000

/**
 * How far back sleep spans are kept. Every judgement the clock serves is bounded by a watchdog
 * window of under three hours; a timestamp older than this is judged on wall time alone, which
 * over-reports its silence — the same answer the wall-clock watchdog gave before this clock existed.
 */
const SPAN_RETAIN_MS = 24 * 60 * 60_000

/** A cap on remembered spans, in case a machine sleeps more often than the retention window holds. */
const SPAN_CAP = 128

export type AwakeClockSources = {
  wallNow: () => number
  /** Never runs backward or follows wall corrections. It may count sleep (macOS and Windows
   *  Node clocks do) or not (Linux CLOCK_MONOTONIC); the clock is correct either way. */
  monotonicNow: () => number
  /** Runs `beat` once after `ms`. Timers do not fire while the machine sleeps. */
  after: (beat: () => void, ms: number) => void
}

export type AwakeClock = {
  /**
   * Milliseconds of awake time in the wall interval [sinceWall, now]: the stretches the process did
   * not run in are removed, and the answer is never negative (a wall step back reads as zero).
   */
  awakeSince(sinceWall: number): number
  /** Not suspended, and awake for at least `settleMs` since the last wake. */
  settled(settleMs: number): boolean
  suspend(): void
  resume(): void
}

const SYSTEM_SOURCES: AwakeClockSources = {
  // Read through the globals each time so a test's fake clocks apply.
  wallNow: () => Date.now(),
  monotonicNow: () => globalThis.performance.now(),
  after: (beat, ms) => {
    setTimeout(beat, ms).unref()
  }
}

export function createAwakeClock(sources: AwakeClockSources = SYSTEM_SOURCES): AwakeClock {
  const { wallNow, monotonicNow } = sources
  const createdAt = { wall: wallNow(), monotonic: monotonicNow() }
  /** Monotonic time excluded from awake time (drives `settled`, never the wall answers). */
  let slept = 0
  let suspendedAt: number | null = null
  /** The wall instant the suspension began; a dark wake may re-suspend, earliest kept. */
  let suspendedWall: number | null = null
  /** Monotonic start of the current stretch the process has run without a gap. */
  let runningSince = createdAt.monotonic
  /** Awake reading at the last wake; null until the machine is seen to wake. */
  let lastWakeAt: number | null = null
  let sample = { ...createdAt }
  let lastReadAt = createdAt.monotonic
  let beating = false
  /** Wall intervals the process did not run in, chronological, merged on push. */
  const spans: { from: number; to: number }[] = []

  const awake = (monotonic: number): number =>
    monotonic - createdAt.monotonic - slept - (suspendedAt === null ? 0 : monotonic - suspendedAt)

  /** Records a stretch the process did not run in; overlapping or touching spans are one span. */
  const recordSleep = (from: number, to: number): void => {
    if (to <= from) {
      return
    }
    const last = spans.at(-1)
    if (last !== undefined && from <= last.to) {
      last.from = Math.min(last.from, from)
      last.to = Math.max(last.to, to)
    } else {
      spans.push({ from, to })
    }
    while (spans.length >= SPAN_CAP) {
      spans.shift()
    }
    const cutoff = sample.wall - SPAN_RETAIN_MS
    while (spans.length > 0 && (spans[0]?.to ?? 0) < cutoff) {
      spans.shift()
    }
  }

  const endSuspension = (resumedAt: number, resumedWall: number): void => {
    if (suspendedAt === null) {
      return
    }
    slept += Math.max(0, resumedAt - suspendedAt)
    recordSleep(suspendedWall ?? resumedWall, resumedWall)
    suspendedAt = null
    suspendedWall = null
    lastWakeAt = awake(resumedAt)
  }

  /** Reads both clocks and records any stretch the process did not run as a wake. */
  const observe = (afterIdle: boolean): number => {
    const wall = wallNow()
    const monotonic = monotonicNow()
    const sinceMonotonic = monotonic - sample.monotonic
    // A counter that counts sleep shows the gap itself; one that excludes it shows only on the
    // wall. After an unsampled idle stretch, only the wall gap is evidence of sleep.
    const counterGap =
      !afterIdle && (sinceMonotonic < 0 || sinceMonotonic > AWAKE_CLOCK_SLEEP_GAP_MS)
    const wallGap = wall - sample.wall - sinceMonotonic > AWAKE_CLOCK_SLEEP_GAP_MS
    const previous = sample
    sample = { wall, monotonic }
    if (counterGap || wallGap) {
      runningSince = monotonic
      if (suspendedAt === null) {
        // A suspension's span is recorded on resume; outside one, record the gap now.
        slept += counterGap ? sinceMonotonic : 0
        lastWakeAt = awake(monotonic)
        recordSleep(previous.wall, wall)
      }
    }
    if (suspendedAt !== null && monotonic - runningSince >= LOST_RESUME_MS) {
      endSuspension(Math.max(suspendedAt, runningSince), wall)
    }
    return monotonic
  }

  const beat = (): void => {
    const monotonic = observe(false)
    beating = monotonic - lastReadAt < AWAKE_CLOCK_IDLE_MS
    if (beating) {
      sources.after(beat, AWAKE_CLOCK_HEARTBEAT_MS)
    }
  }

  const read = (): number => {
    const monotonic = observe(!beating)
    lastReadAt = monotonic
    if (!beating) {
      beating = true
      sources.after(beat, AWAKE_CLOCK_HEARTBEAT_MS)
    }
    return monotonic
  }

  return {
    awakeSince(sinceWall) {
      read()
      const wall = sample.wall
      let elapsed = Math.max(0, wall - sinceWall)
      for (const span of spans) {
        const overlap = Math.min(span.to, wall) - Math.max(span.from, sinceWall)
        if (overlap > 0) {
          elapsed -= overlap
        }
      }
      return Math.max(0, elapsed)
    },
    settled(settleMs) {
      const monotonic = read()
      return (
        suspendedAt === null && (lastWakeAt === null || awake(monotonic) - lastWakeAt >= settleMs)
      )
    },
    suspend() {
      // Dark wake can re-suspend without a resume; keep the earliest stamp.
      const monotonic = read()
      if (suspendedAt === null) {
        suspendedAt = monotonic
        suspendedWall = wallNow()
        runningSince = monotonic
      }
    },
    resume() {
      const monotonic = read()
      runningSince = monotonic
      endSuspension(monotonic, wallNow())
    }
  }
}

let systemAwakeClock: AwakeClock | null = null

/**
 * The process-wide awake clock, driven by the system's suspend and resume events where a publisher
 * exists (the desktop registers `powerMonitor`) and by its own sampling everywhere (including
 * orcad). Subscribing replays the current power state, which is harmless here: a resume outside a
 * suspension only restarts the running stretch.
 */
export function getSystemAwakeClock(): AwakeClock {
  if (!systemAwakeClock) {
    const clock = createAwakeClock()
    systemAwakeClock = clock
    subscribeSystemPowerLifecycle({
      onSuspend: () => clock.suspend(),
      onResume: () => clock.resume()
    })
  }
  return systemAwakeClock
}
