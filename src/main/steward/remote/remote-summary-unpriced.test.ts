/**
 * §9's unpriced tally crosses the remote summary (M4 design §6.4): a paired client reads the same
 * number the desktop briefing prints, from the same three-state rule and the same row fold — the
 * summary must not grow a second opinion about whether a run settled at its estimate.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import { remoteSummary } from './remote-projection'

const directories: string[] = []
const stores: LedgerStore[] = []

function store(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-remote-unpriced-'))
  directories.push(directory)
  const opened = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
  stores.push(opened)
  return opened
}

afterEach(() => {
  for (const opened of stores.splice(0)) {
    try {
      opened.close()
    } catch {
      // already closed
    }
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function seedRun(ledger: LedgerStore, id: string): void {
  ledger.startRun({
    id,
    taskId: 'task-1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    agentArgs: '',
    cwd: '/repo',
    environmentId: '/repo',
    ptyId: `pty-${id}`,
    worktreeId: 'repo::/repo'
  })
}

function reserve(ledger: LedgerStore, runId: string, estimatedUsd: number): void {
  ledger.claimReservation({
    projectId: 'project-1',
    runId,
    dayKey: '2026-11-24',
    estimatedUsd,
    caps: { projectUsd: null, globalUsd: null },
    at: 1000
  })
}

function price(ledger: LedgerStore, runId: string, estimatedUsd: number, source = 'session'): void {
  ledger.recordRunCost({
    runId,
    provider: 'claude',
    inputTokens: 10,
    outputTokens: 10,
    estimatedUsd,
    source: source as 'session',
    at: 4000
  })
}

function dbOf(ledger: LedgerStore): Parameters<typeof remoteSummary>[0] {
  return (ledger as unknown as { db: Parameters<typeof remoteSummary>[0] }).db
}

describe('remote summary: the unpriced tally', () => {
  it('counts exactly the runs the briefing would name, by the same three-state rule', () => {
    const ledger = store()
    ledger.upsertProject({
      id: 'project-1',
      worktreeId: 'repo::/repo',
      kind: 'git',
      permissionLevel: 'standard'
    })
    ledger.createTask({
      id: 'task-1',
      projectId: 'project-1',
      goal: 'ship it',
      acceptance: 'tests'
    })
    // Open reservation, no cost row: settlement will read the estimate → named.
    seedRun(ledger, 'open-budget')
    reserve(ledger, 'open-budget', 2)
    ledger.finishRun('open-budget', 'finished', 2000)
    // Settled at the same figure the priced row carries: the money moved at the row → not named.
    seedRun(ledger, 'settled-at-row')
    reserve(ledger, 'settled-at-row', 1)
    ledger.settleReservation('settled-at-row', 1, 3000)
    price(ledger, 'settled-at-row', 1)
    ledger.finishRun('settled-at-row', 'finished', 2000)
    // The row landed after the money moved at the estimate: amounts disagree → named.
    seedRun(ledger, 'late-row')
    reserve(ledger, 'late-row', 2)
    ledger.settleReservation('late-row', 2, 3000)
    price(ledger, 'late-row', 1)
    ledger.finishRun('late-row', 'finished', 2000)
    // A source this build cannot quote settles at the estimate whatever its figure says → named,
    // which only holds while the count reads rows through the settlement's own fold.
    seedRun(ledger, 'odd-source')
    reserve(ledger, 'odd-source', 9)
    ledger.settleReservation('odd-source', 9, 3000)
    price(ledger, 'odd-source', 9, 'legacy')
    ledger.finishRun('odd-source', 'finished', 2000)
    // No reservation at all: no budget ever settled at an estimate → never named.
    seedRun(ledger, 'claimless')
    ledger.finishRun('claimless', 'finished', 2000)
    // Still open: nothing has ended, so nothing settled → never named.
    seedRun(ledger, 'still-open')
    reserve(ledger, 'still-open', 2)

    // Mutations each move this number: drop the reservation check → 4 (claimless joins); drop the
    // amount comparison → 2 (late-row hides); drop the endedAt check → 4 (still-open joins); treat
    // any numeric figure as priced → 2 (odd-source hides).
    expect(remoteSummary(dbOf(ledger), 0, ledger).unpricedEndedRuns).toBe(3)
  })
})
