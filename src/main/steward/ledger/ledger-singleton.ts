import type { LedgerStore } from './store'

/** The process-wide steward ledger. Booted once by Task 6's `bootStewardLedger`; until then launches record nothing. */
let ledger: LedgerStore | null = null
let warnedMissingLedger = false

/**
 * The ledger to write through, or null before boot. Missing boot is not per-launch news: the first
 * lookup warns, later ones stay quiet so a long session cannot flood the log with one line per spawn.
 */
export function getLedger(): LedgerStore | null {
  if (ledger === null && !warnedMissingLedger) {
    warnedMissingLedger = true
    console.warn('[steward] ledger is not booted yet; agent launches are not being recorded')
  }
  return ledger
}

/** Install (or clear) the ledger. Clearing arms the missing-ledger warning for the next lookup. */
export function setLedger(store: LedgerStore | null): void {
  ledger = store
  warnedMissingLedger = false
}
