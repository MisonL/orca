/**
 * Look identity, read from the ledger (M5 §4.2): the task row is the single home of provenance, so
 * every look judgement asks here rather than trusting a trigger it may have been re-delivered with.
 */
import type { LedgerStore } from '../ledger/store-api'

type LookTaskReader = Pick<LedgerStore, 'getTask'>
type LookRunReader = Pick<LedgerStore, 'getRun' | 'getTask'>

export function isLookTask(store: LookTaskReader, taskId: string): boolean {
  return store.getTask(taskId)?.source === 'look-around'
}

export function isLookRun(store: LookRunReader, runId: string): boolean {
  const run = store.getRun(runId)
  return run !== null && isLookTask(store, run.taskId)
}
