/**
 * The awake clock (M4 §8.1 ruling): a watchdog must not count the machine's sleep as a run's
 * silence. Every case drives both clocks by hand, in the shape the two kinds of monotonic counter
 * actually have — one that counts sleep (macOS, Windows) and one that does not (Linux) — and asks
 * the one question the watchdogs ask: how many awake milliseconds lie between a wall stamp and now.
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
  /** The wall clock moved without the process doing anything (an NTP correction). */
  stepWall(ms: number): void
  /** The current wall reading, for stamping a plate the way the ledger stamps an event. */
  wall(): number
  /** A sample at the current instant, as the router's scan takes one. */
  sample(): void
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
    stepWall(ms) {
      wall += ms
    },
    wall: () => wall,
    sample() {
      clock.awakeSince(wall)
    }
  }
}

describe('awake silence through a sleep', () => {
  it('subtracts a sleep the monotonic counter counts (macOS, Windows shape)', () => {
    const h = harness({ countsSleep: true })
    const start = h.wall()
    h.run(30 * SECOND)
    h.sample()
    const beforeSleep = h.wall()
    // Mutation: judge with the wall clock → the eight hours are silence, and a run in flight through
    // an overnight sleep is killed on the first scan after the wake.
    h.sleep(8 * HOUR)
    expect(h.clock.awakeSince(beforeSleep)).toBe(0)
    expect(h.clock.awakeSince(start)).toBe(30 * SECOND)
    // The event written after the wake is judged on its own silence — a comparison against an awake
    // *instant* would put this stamp "in the future" and read the silence as zero for ever.
    // Mutation: subtract every span regardless of the interval → this reads 0 instead of ten minutes.
    const afterWake = h.wall()
    h.run(10 * MINUTE)
    expect(h.clock.awakeSince(afterWake)).toBe(10 * MINUTE)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(true)
  })

  it('subtracts a sleep only the wall clock sees (Linux shape)', () => {
    const h = harness({ countsSleep: false })
    const start = h.wall()
    h.run(30 * SECOND)
    h.sample()
    const beforeSleep = h.wall()
    // Mutation: drop the wall gap → the eight hours count as silence on the one platform whose
    // counter hides sleep, and the wake is never recorded either.
    h.sleep(8 * HOUR)
    expect(h.clock.awakeSince(beforeSleep)).toBe(0)
    expect(h.clock.awakeSince(start)).toBe(30 * SECOND)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(false)
    h.run(WAKE_SETTLE_MS)
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(true)
  })

  it('treats a sleep shorter than the sample threshold as awake time', () => {
    const h = harness({ countsSleep: true })
    h.sample()
    const before = h.wall()
    // Fifty seconds is under the 60-second gap: indistinguishable from a busy stretch, and counting
    // it is the safe side — a minute of phantom silence cannot move a 120-minute verdict.
    // Mutation: treat any gap as a sleep → routine stalls are subtracted from every verdict.
    h.sleep(50 * SECOND)
    expect(h.clock.awakeSince(before)).toBe(50 * SECOND)
  })

  it('reads a wall step back as zero silence, never a negative one', () => {
    const h = harness({ countsSleep: true })
    h.sample()
    const plate = h.wall()
    h.stepWall(-3 * HOUR)
    // Mutation: drop the clamp → a stamp the corrected wall puts in the future reads as -3h, and
    // every comparison against it flips in the one direction that kills.
    expect(h.clock.awakeSince(plate)).toBe(0)
  })
})

describe('suspend and resume', () => {
  it('excludes the span once, keeping the earliest stamp across a dark wake', () => {
    const h = harness({ countsSleep: true })
    const start = h.wall()
    h.sample()
    h.clock.suspend()
    h.sleep(10 * MINUTE)
    // A dark wake suspends again without ever resuming.
    h.clock.suspend()
    h.sleep(10 * MINUTE)
    h.clock.resume()
    expect(h.clock.awakeSince(start)).toBe(0)
    // Mutation: record the span again from the second suspend, or record it twice (the sampler saw
    // the same gap) → the following ten awake minutes are subtracted as well and this reads 0.
    h.run(10 * MINUTE)
    expect(h.clock.awakeSince(start)).toBe(10 * MINUTE)
  })

  it('is not settled until the machine has been fully awake for the settle window', () => {
    const h = harness({ countsSleep: true })
    h.sample()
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
    h.sample()
    h.clock.suspend()
    // The process keeps running (a lost resume), so its heartbeat keeps firing.
    h.run(2 * MINUTE + AWAKE_CLOCK_HEARTBEAT_MS)
    // Mutation: wait for a resume that never comes → the clock believes the machine is suspended for
    // ever: every deadline stops moving, and nothing the watchdog would catch can ever fire.
    expect(h.clock.settled(WAKE_SETTLE_MS)).toBe(true)
  })
})

describe('the idle stretch the clock cannot explain', () => {
  it('does not quietly subtract a long awake gap once the heartbeat has gone idle', () => {
    const h = harness({ countsSleep: true })
    const start = h.wall()
    h.sample()
    // Twenty minutes pass with no read; the heartbeat sees itself idle after fifteen and stops.
    h.run(AWAKE_CLOCK_IDLE_MS + 5 * MINUTE)
    // Mutation: trust the counter gap after an idle stretch → an idle awake stretch is subtracted as
    // a sleep, and the watchdog's view of silence runs behind by every quiet minute.
    expect(h.clock.awakeSince(start)).toBe(AWAKE_CLOCK_IDLE_MS + 5 * MINUTE)
  })
})
