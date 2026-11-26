/**
 * A card that crosses to a paired client must arrive answerable (M4 §6.4, C-M4-18).
 *
 * The outcome DTO used to give a card only its state and a fixed label, so the remote pane could
 * show that a card exists but knew neither what it asks nor the handle an answer names. Three
 * fields close that: the card's kind (which answers it offers, from the same table the desktop
 * uses), `targetId` (`event:<id>` — the one internal id an answer is keyed on), and `hasRun`
 * (a card with no run cannot be retried).
 *
 * The progress watchdog's alert is a third case: it was missing from the projection's kind list
 * entirely, so a run whose commands kept failing was invisible on the remote side.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import type { refKeyOf } from '../ledger/store-remote-refs'
import { remoteOutcomes } from './remote-projection'

const directories: string[] = []
const stores: LedgerStore[] = []

function store(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-remote-cards-'))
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

function dbOf(ledger: LedgerStore): Parameters<typeof refKeyOf>[0] {
  return (ledger as unknown as { db: Parameters<typeof refKeyOf>[0] }).db
}

function seedProject(ledger: LedgerStore): void {
  ledger.upsertProject({
    id: 'project-1',
    worktreeId: 'repo::/repo',
    kind: 'git',
    permissionLevel: 'standard'
  })
}

function seedRun(ledger: LedgerStore): void {
  ledger.createTask({ id: 'task-1', projectId: 'project-1', goal: 'ship it', acceptance: 't' })
  ledger.startRun({
    id: 'run-1',
    taskId: 'task-1',
    agent: 'claude',
    providerSessionId: null,
    launchCommand: 'claude',
    agentArgs: '',
    cwd: '/repo',
    environmentId: '/repo',
    ptyId: 'pty-1',
    worktreeId: 'repo::/repo'
  })
}

function cardOfKind(
  ledger: LedgerStore,
  kind: Parameters<LedgerStore['appendProjectEventOnce']>[0]['kind'],
  options: { runId?: string | null } = {}
): number {
  ledger.appendProjectEventOnce({
    projectId: 'project-1',
    kind,
    dedupeKey: `${kind}:1`,
    payload: JSON.stringify({ detail: 'a card' }),
    runId: options.runId ?? null,
    taskId: null,
    at: 5
  })
  const card = ledger.listProjectEvents('project-1').find((event) => event.kind === kind)
  if (card === undefined) {
    throw new Error(`the ${kind} card was not written`)
  }
  return card.id
}

describe('a card in the remote outcome list', () => {
  it('carries the kind, the answer handle and whether it names a run', () => {
    const ledger = store()
    seedProject(ledger)
    seedRun(ledger)
    const eventId = cardOfKind(ledger, 'evidence-passed', { runId: 'run-1' })
    const row = remoteOutcomes(dbOf(ledger), {}, 10).rows.find((entry) => entry.kind === 'card')
    // Mutation: drop any one of the three → an answerable card arrives either with no buttons
    // (`cardKind` gone), with a wrong handle (`targetId` gone) or offering a retry the router
    // refuses on a card that names no run (`hasRun` gone).
    expect(row?.cardKind).toBe('evidence-passed')
    expect(row?.targetId).toBe(`event:${String(eventId)}`)
    expect(row?.hasRun).toBe(true)
  })

  it('says a card names no run when it carries none', () => {
    const ledger = store()
    seedProject(ledger)
    cardOfKind(ledger, 'budget-stop')
    const row = remoteOutcomes(dbOf(ledger), {}, 10).rows.find((entry) => entry.kind === 'card')
    // Mutation: report every card as run-scoped → the pane offers "retry once" on the budget card,
    // which the router refuses for a card that names no run.
    expect(row?.cardKind).toBe('budget-stop')
    expect(row?.hasRun).toBe(false)
  })

  it('delivers the progress watchdog’s alert, which used to be missing entirely', () => {
    const ledger = store()
    seedProject(ledger)
    seedRun(ledger)
    const eventId = cardOfKind(ledger, 'progress-stalled', { runId: 'run-1' })
    const row = remoteOutcomes(dbOf(ledger), {}, 10).rows.find((entry) => entry.kind === 'card')
    // Mutation: keep the old kind list → a run whose commands keep failing is invisible remotely,
    // while the desktop's own count of waiting cards includes it.
    expect(row?.cardKind).toBe('progress-stalled')
    expect(row?.targetId).toBe(`event:${String(eventId)}`)
  })

  it('leaves out the launch-failure card, which has no answer over RPC', () => {
    const ledger = store()
    seedProject(ledger)
    cardOfKind(ledger, 'launch-failed')
    // `launch-failed` is answered by M2's own marker (`steward:setDecisionHandled`), and RPC has no
    // such method: delivering the row would offer a card nobody can answer from the other machine.
    expect(remoteOutcomes(dbOf(ledger), {}, 10).rows.filter((row) => row.kind === 'card')).toEqual(
      []
    )
  })
})
