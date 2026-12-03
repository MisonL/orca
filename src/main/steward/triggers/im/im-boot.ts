/**
 * Boot the IM half of the steward for a host that owns the router lease (M4 §5.3 7H).
 *
 * It composes the two pieces that must agree: ingress events go through `deliverImEvent` (the one
 * place an IM message becomes a trigger), and the credential file lives beside the ledger
 * (`im-credentials.json`, 0600) rather than in settings. A disabled switch, an unusable credential
 * file, or a platform that fails to start leaves the router running without IM: messaging is an
 * addition to the steward, never a reason for it not to judge.
 */
import { dirname, join } from 'node:path'
import type { RouterTrigger } from '../../../../shared/steward-m3-types'
import type {
  StewardImConnection,
  StewardImSettings
} from '../../../../shared/steward-settings-types'
import type { LedgerStore } from '../../ledger/store'
import { thisBuildPrerequisites } from '../build-capabilities'
import type { AvailablePrerequisites } from '../trigger-model'
import { createImChatRateGate } from './im-rate-gate'
import type { ImCredentialEntry } from './im-credentials'
import { createDegradedImRuntime, startImRuntime, type ImRuntimeHandle } from './im-runtime'
import type { ImWriteBackHost } from '../../router/router-actions'
import { deliverImEvent, deliverImRejection } from './im-deliver'
import type { ImAdapter } from './im-types'

export type StewardImBootInput = {
  settings: () => StewardImSettings | undefined
  /** The ledger's path; the credential file sits beside it, as `userData/steward/…` does. */
  ledgerPath: string
  store: LedgerStore
  submit: (trigger: RouterTrigger) => Promise<unknown> | void
  capabilities?: () => AvailablePrerequisites
  now?: () => number
  /** Test seam: build an adapter without the platform SDKs. */
  buildAdapter?: (
    connection: StewardImConnection,
    entry: ImCredentialEntry
  ) => Promise<ImAdapter | null>
}

/** `null` means IM is off for this host (disabled switch or a failure it must survive). */
export async function startStewardIm(input: StewardImBootInput): Promise<ImRuntimeHandle | null> {
  const settings = input.settings()
  if (settings?.enabled !== true) {
    return null
  }
  const capabilities = input.capabilities ?? thisBuildPrerequisites
  const rateGate = createImChatRateGate()
  const now = input.now ?? Date.now
  try {
    return await startImRuntime({
      settings: input.settings,
      credentialsPath: join(dirname(input.ledgerPath), 'im-credentials.json'),
      store: input.store,
      onEvent: (event) => {
        const current = input.settings()
        // The master switch is read per event: turning IM off stops dispatch immediately, even
        // though the platform connection's own close waits for the host (or the router teardown).
        if (current?.enabled !== true) {
          return Promise.resolve('blocked')
        }
        return deliverImEvent(
          {
            store: input.store,
            // A chat unbound in the profile stops being accepted on the next message, not on the
            // next restart.
            connections: current.connections ?? [],
            capabilities,
            submit: input.submit,
            rateGate,
            now
          },
          event
        )
      },
      onRejected: (rejection) => {
        const current = input.settings()
        if (current?.enabled !== true) {
          return Promise.resolve('blocked')
        }
        return deliverImRejection(
          {
            store: input.store,
            connections: current.connections ?? [],
            capabilities,
            submit: input.submit,
            rateGate,
            now
          },
          rejection
        )
      },
      now,
      ...(input.buildAdapter === undefined ? {} : { buildAdapter: input.buildAdapter })
    })
  } catch (error) {
    console.error('[steward] IM did not start; the router keeps judging without it:', error)
    // Enabled but broken is not "off": keep the write-back entries alive so every skipped send is
    // recorded and visible in the brief rather than silently dropped.
    return createDegradedImRuntime(input.store, now)
  }
}

/**
 * The write-back handle the router receives before the IM runtime exists. The host starts ingress
 * after the router is registered (so an inbound message already has a submit to reach), then attaches
 * the real handle here; a stop before the attach was a start that lost its lease, and `stop()` keeps
 * that handle closed when it arrives.
 */
export function forwardImHandle(): {
  host: ImWriteBackHost
  attach(handle: ImRuntimeHandle | null): void
  stop(): Promise<void>
} {
  let handle: ImRuntimeHandle | null = null
  let stopped = false
  return {
    host: {
      writeBackAnswer: (input) => handle?.writeBackAnswer(input) ?? Promise.resolve(),
      notifyScheduleFired: (input) => handle?.notifyScheduleFired(input) ?? Promise.resolve(),
      stop: async () => {
        stopped = true
        await handle?.stop()
      }
    },
    attach(next) {
      handle = next
      if (stopped) {
        void next?.stop().catch((error: unknown) => {
          console.error('[steward] IM runtime stop after a late attach failed:', error)
        })
      }
    },
    stop: async () => {
      stopped = true
      await handle?.stop()
    }
  }
}
