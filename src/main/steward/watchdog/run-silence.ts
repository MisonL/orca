import type { LedgerStore } from '../ledger/store'
import type { StewardRun } from '../ledger/types'

/**
 * How long one run has stayed silent (M4 §6.1, C-M4-20). Pure and testable on its own: the watchdogs
 * decide, this file only measures.
 *
 * The measure is the run's plate: the newest of its own recorded facts — the start, an event, and the
 * `command` events a heartbeating worker writes through `steward verify` while it works on something
 * long. A run is never read through a "recent window" of some other run's history, so two runs of the
 * same task are judged separately, which is the whole point of a per-run watchdog.
 */

/**
 * The facts that count as progress: the run's start and any event it recorded. The whole event list is
 * read on purpose — `listEvents`' `limit` keeps the newest rows but drops the *oldest* one from the
 * answer, so a one-row read cannot say when the run last spoke.
 */
export function runPlate(store: LedgerStore, run: Pick<StewardRun, 'id' | 'startedAt'>): number {
  const newest = store.listEvents(run.id).at(-1)?.at ?? run.startedAt
  return Math.max(run.startedAt, newest)
}

/** How long the run has been silent as of `now`. Never negative: a clock that stepped back reads as zero. */
export function silentFor(plate: number, now: number): number {
  return Math.max(0, now - plate)
}

/** True when the run has been silent for at least `minutes` — the boundary is inclusive. */
export function silentAtLeast(plate: number, now: number, minutes: number): boolean {
  return silentFor(plate, now) >= minutes * 60_000
}
