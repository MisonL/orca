/**
 * The change feed's host side (§6.4): the gateway forwards the ledger's own notifier as ref
 * frames, and a control write by a paired client is itself a change nothing else would push.
 *
 * The path assertion is the boundary rule, not a nicety: `projectId` embeds an absolute worktree
 * path, and the frame must carry the ref the client was handed (or null), never the id.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedgerDatabase } from '../ledger/open-ledger'
import { ledgerStoreOn, type LedgerStore } from '../ledger/store'
import { emitStewardChanged } from '../ledger/change-notifier'
import { remoteRefFor } from '../ledger/store-remote-refs'
import type { refKeyOf } from '../ledger/store-remote-refs'
import type { StewardLeaseOwner } from '../lease/lease-owner'
import type { StewardRemoteChange } from '../../../shared/steward-remote-types'
import { createStewardRemoteGateway } from './steward-remote-gateway'

const SECRET_PATH = '/Users/mison/Documents/private-repo'
const PROJECT_ID = `project:repo123::${SECRET_PATH}`
const CALLER = { kind: 'paired-device', deviceId: 'device-1' } as const

/** The store's connection, as the ref helpers declare it. */
type RemoteRefDb = Parameters<typeof refKeyOf>[0]

const directories: string[] = []
const stores: LedgerStore[] = []
const unsubscribes: (() => void)[] = []

function store(): LedgerStore {
  const directory = mkdtempSync(join(tmpdir(), 'steward-gateway-feed-'))
  directories.push(directory)
  const opened = ledgerStoreOn(openLedgerDatabase(join(directory, 'ledger.db')))
  stores.push(opened)
  return opened
}

function seedProject(ledger: LedgerStore): void {
  ledger.upsertProject({
    id: PROJECT_ID,
    worktreeId: `repo123::${SECRET_PATH}`,
    kind: 'git',
    permissionLevel: 'standard'
  })
}

function dbOf(ledger: LedgerStore): RemoteRefDb {
  return (ledger as unknown as { db: RemoteRefDb }).db
}

function gatewayOn(ledger: LedgerStore) {
  return createStewardRemoteGateway({ store: ledger, router: null, lease: null })
}

function collect(gateway: ReturnType<typeof gatewayOn>): StewardRemoteChange[] {
  const frames: StewardRemoteChange[] = []
  const stop = gateway.subscribeChanges((change) => frames.push(change))
  unsubscribes.push(stop)
  return frames
}

afterEach(() => {
  for (const stop of unsubscribes.splice(0)) {
    stop()
  }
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

describe('the remote change feed', () => {
  it("forwards the notifier's project as the ref the client was handed, never the path", () => {
    const ledger = store()
    seedProject(ledger)
    const ref = remoteRefFor(dbOf(ledger), 'project', PROJECT_ID, 1)
    const frames = collect(gatewayOn(ledger))

    emitStewardChanged('project', PROJECT_ID)
    // Mutation: emit `projectId` as given → the frame carries the absolute path.
    expect(frames).toEqual([{ scope: 'project', projectRef: ref }])
    expect(JSON.stringify(frames)).not.toContain(SECRET_PATH)
  })

  it('sends a null project for a change that has none, and for a project never handed out', () => {
    const ledger = store()
    seedProject(ledger)
    const frames = collect(gatewayOn(ledger))

    emitStewardChanged('all')
    // Mutation: create a ref on demand here → the second frame below carries a ref for a project
    // this client was never shown.
    emitStewardChanged('project', PROJECT_ID)
    expect(frames).toEqual([
      { scope: 'all', projectRef: null },
      { scope: 'project', projectRef: null }
    ])
  })

  it('stops forwarding once the subscription ends', () => {
    const ledger = store()
    const gateway = gatewayOn(ledger)
    const frames: StewardRemoteChange[] = []
    const stop = gateway.subscribeChanges((change) => frames.push(change))
    emitStewardChanged('all')
    stop()
    // Mutation: keep the listener after unsubscribe → the second change below still arrives.
    emitStewardChanged('all')
    expect(frames).toHaveLength(1)
  })

  it('pushes a global pause written through control', () => {
    const ledger = store()
    const gateway = createStewardRemoteGateway({
      store: ledger,
      router: null,
      lease: { holdsLease: () => true } as unknown as StewardLeaseOwner
    })
    const frames = collect(gateway)
    // Mutation: drop `emitStewardChanged` from the control branch → a paired client's own pause is
    // the one change nobody would hear, because the router does not write it.
    expect(gateway.control({ action: 'pause-global', until: Date.now() + 60_000 }, CALLER)).toEqual(
      { ok: true }
    )
    expect(frames).toEqual([{ scope: 'all', projectRef: null }])
  })

  it('pushes a project pause as that project', () => {
    const ledger = store()
    seedProject(ledger)
    const ref = remoteRefFor(dbOf(ledger), 'project', PROJECT_ID, 1)
    const gateway = createStewardRemoteGateway({
      store: ledger,
      router: null,
      lease: { holdsLease: () => true } as unknown as StewardLeaseOwner
    })
    const frames = collect(gateway)
    expect(
      gateway.control(
        { action: 'pause-project', projectRef: ref, until: Date.now() + 60_000 },
        CALLER
      )
    ).toEqual({ ok: true })
    expect(frames).toEqual([{ scope: 'project', projectRef: ref }])
  })
})
