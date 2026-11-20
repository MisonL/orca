/**
 * The awake clock (M4 §8.1 ruling): a watchdog must not count the machine's sleep as a run's
 * silence. Every case drives both clocks by hand, in the shape the two kinds of monotonic counter
 * actually have — one that counts sleep (macOS, Windows) and one that does not (Linux).
 */
import { describe, expect, it } from 'vitest'
import {
  AWAKE_CLOCK_HEARTBEAT_MS,
  AWAKE_CLOCK_IDLE_MS,
  WAKE_SETTLE_MS,
  createAwakeClock,
  type AwakeClock,
  type AwakeClockSources
} from './awake-clock'

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

type Harness = {
  clock: AwakeClock
  /** Time passing while the process runs: both readings move together and the heartbeat fires. */
  run(ms: number): void
  /** Time passing while the machine sleeps: nothing fires. `countsSleep` is the counter's shape. */
  sleep(ms: number): void
  /** A reading taken now, as the router's scan would take it. */
  read(): number
}

function harness(options: { countsSleep: boolean }): Harness {
  let wall = 1_700_000_000_000
  let monotonic = 5_000_000
  const pending: { at: number; beat: () => void }[] = []
  const sources: AwakeClockSources = {
    wallNow: () => wall,
    monotonicNow: () => monotonic,
    after: (beat, ms) => {
      pending.push({ at: monotonic + ms, beat })
    }
  }
  const clock = createAwakeClock(sources)
  const fireDueBeats = (): void => {
    for (;;) {
      const index = pending.findIndex((timer) => timer.at <= monotonic)
      if (index === -1) {
        return
      }
      const [timer] = pending.splice(index, 1)
      timer?.beat()
    }
  }
  return {
    clock,
    run(ms) {
      for (let left = ms; left > 0; left -= SECOND) {
        const advance = Math.min(SECOND, left)
        wall += advance
        monotonic += advance
        fireDueBeats()
      }
    },
    sleep(ms) {
      wall += ms
      if (options.countsSleep) {
        monotonic += ms
      }
    },
    read: () => clock.now()
  }
}

describe('awake time through a sleep', () => {
  it('stands still through a sleep the monotonic counter counts (macOS, Windows shape)', () => {
    const h = harness({ countsSleep: true })
    const start = h.read()
    h.run(30 * SECOND)
    // Sampled right before the sleep, so the gap the wake sees is the sleep itself and nothing else.
    const beforeSleep = h.read()
    expect(beforeSleep - start).toBe(30 * SECOND)
    // Mutation: drop the counter gap → the eight hours are awake time, and a run in flight through
    // an overnight sleep looks eight hours silent to the next scan.
    h.sleep(8 * HOUR)
    expect(h.read() - beforeSleep).toBe(0)
    // The sleep is a wake the clock saw: nothing may start until the machine has settled.
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(false)
    h.run(WAKE_SETTLE_MS)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(true)
  })

  it('stands still through a sleep only the wall clock sees (Linux shape)', () => {
    const h = harness({ countsSleep: false })
    h.run(30 * SECOND)
    const beforeSleep = h.read()
    // Mutation: drop the wall gap → the wake is never recorded, `settled()` stays true through it,
    // and scheduled work starts inside the dark wake on the one platform whose counter hides sleep.
    h.sleep(8 * HOUR)
    expect(h.read() - beforeSleep).toBe(0)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(false)
    h.run(WAKE_SETTLE_MS)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(true)
  })

  it('treats a sleep shorter than the sample threshold as awake time', () => {
    const h = harness({ countsSleep: true })
    const before = h.read()
    // Fifty seconds is under the 60-second gap: indistinguishable from a busy stretch, and counting
    // it is the safe side — a minute of phantom silence cannot move a 120-minute verdict.
    // Mutation: treat any gap as a sleep → routine stalls are subtracted from every deadline.
    h.sleep(50 * SECOND)
    expect(h.read() - before).toBe(50 * SECOND)
  })
})

describe('suspend and resume', () => {
  it('excludes the span, and keeps the earliest stamp across a dark wake', () => {
    const h = harness({ countsSleep: true })
    const start = h.read()
    h.clock.suspend()
    h.sleep(10 * MINUTE)
    // A dark wake suspends again without ever resuming.
    h.clock.suspend()
    h.sleep(10 * MINUTE)
    h.clock.resume()
    // Mutation: stamp the suspension at the second suspend → the first ten minutes are counted as
    // awake time, which a long dark wake makes into an hour of phantom silence.
    expect(h.read() - start).toBe(0)
  })

  it('is not settled until the machine has been fully awake for the settle window', () => {
    const h = harness({ countsSleep: true })
    h.read()
    h.clock.suspend()
    h.sleep(HOUR)
    h.clock.resume()
    // Mutation: answer `settled` from "not suspended" alone → scheduled work starts inside a dark
    // wake and is frozen again a second later.
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(false)
    h.run(WAKE_SETTLE_MS - SECOND)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(false)
    h.run(SECOND)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(true)
  })

  it('ends a suspension whose resume event never came', () => {
    const h = harness({ countsSleep: true })
    h.read()
    h.clock.suspend()
    // The process keeps running (a lost resume), so its heartbeat keeps firing.
    h.run(2 * MINUTE + AWAKE_CLOCK_HEARTBEAT_MS)
    // Mutation: wait for a resume that never comes → the clock believes the machine is suspended for
    // ever: every deadline stops moving, and nothing the watchdog would catch can ever fire.
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(true)
    expect(h.read()).toBeGreaterThan(0)
  })
})

describe('the idle stretch the clock cannot explain', () => {
  it('does not call a long awake gap a sleep once the heartbeat has gone idle', () => {
    const h = harness({ countsSleep: true })
    const start = h.read()
    // Twenty minutes pass with no read; the heartbeat sees itself idle after fifteen and stops.
    h.run(AWAKE_CLOCK_IDLE_MS + 5 * MINUTE)
    // Mutation: apply the counter gap after an idle stretch → an idle awake hour is excluded as a
    // sleep, and the watchdog's clock runs behind the wall by every minute the router was quiet.
    expect(h.read() - start).toBe(AWAKE_CLOCK_IDLE_MS + 5 * MINUTE)
  })
})
