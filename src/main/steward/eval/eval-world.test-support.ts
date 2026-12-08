/**
 * A fake external world for the steward's end-to-end scenarios (M4 eval slice).
 *
 * The router's unit tests drive `submit` by hand; the adapter tests stop at their own doubles. The
 * gap this harness closes is the seam between them: a platform delivery goes through the real
 * adapter entry point (`deliverImEvent`, rate gate and admission included), its submit is wired to
 * the real router runner, and the scenario reads the ledger and the fake dispatch afterwards. One
 * scenario therefore proves the composition — IM allow-list → ledger row → judgement → dispatch —
 * rather than each half in isolation.
 *
 * The harness only exists for `*.eval.test.ts` files; production code never imports it.
 */
import type {
  StewardBudgetSettings,
  StewardImConnection,
  StewardImProjectBinding
} from '../../../shared/steward-settings-types'
import type { RouterTrigger } from '../../../shared/steward-m3-types'
import { budgetPlanOf } from '../budget/budget-plan'
import type { RouterDeps, RouterRunner } from '../router/runner'
import { makeRunner, seedProject, state } from '../router/runner.test-support'
import type { DispatchTaskInput } from '../dispatch/dispatch-plan'
import type { LedgerStore } from '../ledger/store'
import { thisBuildPrerequisites } from '../triggers/build-capabilities'
import { deliverImEvent } from '../triggers/im/im-deliver'
import { createImChatRateGate } from '../triggers/im/im-rate-gate'
import type { ImAck, ImChat, ImEvent, ImPrincipal } from '../triggers/im/im-types'
import { imExternalId, imOriginKey, type ImOrigin } from '../triggers/origin-keys'

/** The scenario clock: every adapter and runner read it; nothing in a scenario touches the wall. */
export const EVAL_NOW = 1_700_000_000_000

const SLACK_CHAT_ID = 'C-atlas'
const ALICE: ImPrincipal = { kind: 'slack-user-id', value: 'U-alice' }

/** The one connection the default world configures: project p1, one chat, alice as the sender. */
export function slackConnection(
  overrides: Partial<StewardImConnection> = {},
  binding: Partial<StewardImProjectBinding> = {}
): StewardImConnection {
  return {
    id: 'team-a',
    source: 'slack',
    transport: 'slack-socket-mode',
    tenant: 'T-team',
    appId: 'B-bot',
    credentialRef: 'team-a',
    projects: [
      {
        projectId: 'p1',
        chats: [SLACK_CHAT_ID],
        allowFrom: [ALICE],
        ...binding
      }
    ],
    ...overrides
  }
}

export type ImDelivery = {
  text: string
  messageId?: string
  from?: ImPrincipal
  chatId?: string
  at?: number
}

export type ImDeliveryResult = { ack: ImAck; externalId: string; originKey: string }

export type EvalWorld = {
  store: LedgerStore
  runner: RouterRunner
  /** Every dispatch the loop performed, as the fake host saw it. */
  dispatched: DispatchTaskInput[]
  /** Seats the standard project (p1) the scenarios' bindings point at. */
  seedProject(): void
  /** The platform's delivery, through the real adapter path and into the real runner. */
  deliverIm(delivery: ImDelivery): Promise<ImDeliveryResult>
  /**
   * Waits for every submit the adapters handed to the router. `submitPending` acknowledges the
   * platform before the router drafts (the pending row is the durability), so a scenario drains
   * before reading the ledger.
   */
  drain(): Promise<void>
}

export function createEvalWorld({
  im = [slackConnection()],
  budget,
  over = {}
}: {
  im?: StewardImConnection[]
  /** The compiled dollar budget the router judges against, exactly as the host would pass it. */
  budget?: (now: number) => ReturnType<typeof budgetPlanOf>
  over?: Partial<RouterDeps>
} = {}): EvalWorld {
  const runner = makeRunner({
    ...(budget === undefined ? {} : { budget }),
    ...over
  })
  const rateGate = createImChatRateGate()
  const pending: Promise<unknown>[] = []
  const submit = (trigger: RouterTrigger): Promise<unknown> => {
    const outcome = runner.submit(trigger)
    pending.push(outcome)
    return outcome
  }

  return {
    // Live bindings, not captured values: a second `createEvalWorld()` in the same file replaces
    // `state`, and a world holding a stale array would report "no dispatch" for someone else's run.
    get store(): LedgerStore {
      return state.store
    },
    runner,
    get dispatched(): DispatchTaskInput[] {
      return state.dispatched
    },
    seedProject() {
      seedProject()
    },
    async deliverIm(delivery: ImDelivery): Promise<ImDeliveryResult> {
      const chatId = delivery.chatId ?? SLACK_CHAT_ID
      const chat: ImChat = {
        tenant: 'T-team',
        appId: 'B-bot',
        source: 'slack',
        chatId
      }
      const origin: ImOrigin = {
        tenant: chat.tenant,
        appId: chat.appId,
        source: chat.source,
        chat: chat.chatId,
        thread: chat.chatId
      }
      const messageId = delivery.messageId ?? 'm-1'
      const at = delivery.at ?? EVAL_NOW
      const event: ImEvent = {
        source: 'slack',
        externalId: imExternalId(origin, messageId),
        originKey: imOriginKey(origin),
        projectHint: null,
        text: delivery.text,
        from: delivery.from ?? ALICE,
        chat,
        reply: { kind: 'chat', chat },
        messageAt: at,
        receivedAt: at
      }
      const ack = await deliverImEvent(
        {
          store: state.store,
          connections: im,
          capabilities: thisBuildPrerequisites,
          submit,
          rateGate,
          now: () => at
        },
        event
      )
      return { ack, externalId: event.externalId, originKey: event.originKey }
    },
    async drain(): Promise<void> {
      await Promise.allSettled(pending.splice(0))
    }
  }
}

/** A compiled budget for scenarios that exercise §9: the same shape the host hands the router. */
export function budgetOf(
  settings: StewardBudgetSettings
): (now: number) => ReturnType<typeof budgetPlanOf> {
  return (now) => budgetPlanOf(settings, now)
}
