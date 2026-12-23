/**
 * The steward's own RPC answers on an orcad host (M4 design §6.2, §6.4, §8.2).
 *
 * Installing this is what turns the four read methods, the change feed and the two write methods from
 * `steward_unavailable` into answers. It is built from three facts the orcad startup already has —
 * the ledger, the live router handle (or null when this host is a viewer), and the lease token —
 * and nothing else; the RPC layer itself stays free of the ledger (`steward-read-rpc.ts`).
 *
 * Two rules shape the two writes:
 *
 * 1. **Writes go to the router, never to the ledger directly.** A card answer is the same
 *    `handleHumanAction` the desktop's IPC calls when it owns the router; pause/resume are the two
 *    control-state writes the router's own gates read. A lease holder that has no router (its runtime
 *    could not be wired) answers `steward_router_unavailable` rather than writing half of an answer.
 * 2. **Refs never become ids by guessing.** `projectRef` is translated through `steward_remote_refs`;
 *    a ref nobody handed out is `steward_unknown_ref`, and a raw `projectId` (which contains a path)
 *    fails the ref format test before any lookup.
 */
import {
  installStewardRemoteGateway,
  STEWARD_RPC_ERROR_CODES,
  type StewardRemoteCaller,
  type StewardRemoteGateway,
  type StewardRefusal
} from '../../runtime/rpc/steward-read-rpc'
import type { StewardLeaseOwner } from '../lease/lease-owner'
import type { HumanAction } from '../../../shared/steward-m3-types'
import type { RouterActions } from '../router/router-actions'
import type { LedgerStore } from '../ledger/store'
import { lookupRemoteRef, refKeyOf, unknownRefMessage } from '../ledger/store-remote-refs'
import { addStewardChangeListener, emitStewardChanged } from '../ledger/change-notifier'
import {
  remoteDecisions,
  remoteOutcomes,
  remoteProjects,
  remoteSummary
} from '../remote/remote-projection'

export type StewardGatewayInput = {
  /**
   * The lease holder's own store: read projections and the two control writes both go through it, so
   * they share one connection and one serialized writer.
   */
  store: LedgerStore
  /** Present only in the process that holds the lease and has a router; null is a viewer host. */
  router: RouterActions | null
  /** The lease this host holds, or null when it is a viewer. Fencing is checked on every write. */
  lease: StewardLeaseOwner | null
  now?: () => number
}

/** The store's connection; kept explicit so every projection and ref lookup agrees. */
type LedgerDb = Parameters<typeof refKeyOf>[0]

export function createStewardRemoteGateway(input: StewardGatewayInput): StewardRemoteGateway & {
  dispose(): void
} {
  const now = input.now ?? Date.now
  const db = (input.store as unknown as { db: LedgerDb }).db

  const leaseRefusal = (): StewardRefusal | null => {
    if (input.lease === null) {
      return {
        ok: false,
        code: STEWARD_RPC_ERROR_CODES.notOwner,
        message: 'This host is not the steward instance; nothing here may write or judge'
      }
    }
    if (!input.lease.holdsLease()) {
      return {
        ok: false,
        code: STEWARD_RPC_ERROR_CODES.notOwner,
        message: 'This host no longer holds the steward lease; another instance took over'
      }
    }
    return null
  }

  const routerRefusal = (): StewardRefusal | null => {
    const lease = leaseRefusal()
    if (lease !== null) {
      return lease
    }
    return input.router === null
      ? {
          ok: false,
          code: STEWARD_RPC_ERROR_CODES.routerUnavailable,
          message:
            'The steward router is not running on this host; the answer cannot be applied here'
        }
      : null
  }

  const projectIdOfRef = (projectRef: string): string | null => refKeyOf(db, 'project', projectRef)

  /**
   * §8.2 requires every control action to leave an audit event: `who` (the paired device id, or
   * `local` for an owner process), `what`, and `why`. It is written *after* the state change and in
   * its own commit on purpose — an audit row that could roll the pause back would trade the person's
   * intent for bookkeeping. A failure to write it is logged, not hidden.
   */
  const audit = (
    projectId: string,
    caller: StewardRemoteCaller,
    what: string,
    why: string
  ): void => {
    try {
      const who = caller.deviceId ?? caller.kind
      input.store.appendProjectEventOnce({
        projectId,
        kind: 'note',
        dedupeKey: null,
        payload: JSON.stringify({
          audit: true,
          what,
          why,
          who,
          at: now(),
          // The timeline shows a note's `payload.text` and falls back to raw JSON without it, so an
          // audit row a person cannot read is an audit row that did not happen.
          text: why === '' ? `${what} by ${who}` : `${what} by ${who} · ${why}`
        }),
        at: now()
      })
    } catch (error) {
      console.error('[steward] control audit event could not be written:', error)
    }
  }

  /**
   * §8.2's audit for a control action that belongs to no project: the global pause/resume. It gets
   * its own persisted row (`steward_control_audit`, ledger v13) instead of the console line it used
   * to be — a restart erased who paused the fleet, exactly what an audit exists for. Same
   * best-effort rule as `audit`: written after the state change, a failure logged, never hidden.
   */
  const auditGlobal = (caller: StewardRemoteCaller, what: string, why: string): void => {
    try {
      input.store.appendControlAudit({ what, why, who: caller.deviceId ?? caller.kind }, now())
    } catch (error) {
      console.error('[steward] global control audit event could not be written:', error)
    }
  }

  return {
    summary: (sinceAt) => remoteSummary(db, sinceAt, input.store),
    projects: (arg) => remoteProjects(db, arg, now()),
    decisions: (arg) => remoteDecisions(db, arg, now()),
    outcomes: (arg) => remoteOutcomes(db, arg, now()),

    /**
     * The ledger's own change signal, forwarded as the ref-vocabulary frame. `projectId` is a path and
     * must not cross (§6.4's boundary rule), so it is translated to the ref the client was handed; a
     * project whose ref was never handed out sends `null` rather than the raw id.
     */
    subscribeChanges(listener) {
      return addStewardChangeListener((scope, projectId) => {
        listener({
          scope,
          projectRef: projectId === undefined ? null : lookupRemoteRef(db, 'project', projectId)
        })
      })
    },

    async humanAction(arg, _caller) {
      const refused = routerRefusal()
      if (refused !== null) {
        return refused
      }
      try {
        await (input.router as RouterActions).handleHumanAction({
          action: arg.action as HumanAction,
          targetId: arg.targetId,
          ...(arg.feedback === undefined ? {} : { feedback: arg.feedback })
        })
        return { ok: true }
      } catch (error) {
        return {
          ok: false,
          code: STEWARD_RPC_ERROR_CODES.refused,
          message: error instanceof Error ? error.message : String(error)
        }
      }
    },

    control(arg, caller) {
      const refused = leaseRefusal()
      if (refused !== null) {
        return refused
      }
      const at = now()
      switch (arg.action) {
        case 'pause-global':
          input.store.setGlobalPauseUntil(arg.until, at)
          auditGlobal(caller, `pause-global until ${String(arg.until)}`, 'paused by a person')
          // Control rows are written by this gateway, not by the router, so nothing else would push
          // the change: a reader listening on the feed must hear a pause the moment it is recorded.
          emitStewardChanged('all')
          return { ok: true }
        case 'resume-global':
          input.store.setGlobalPauseUntil(null, at)
          auditGlobal(caller, 'resume-global', 'resumed by a person')
          emitStewardChanged('all')
          return { ok: true }
        case 'pause-project':
        case 'resume-project': {
          const projectId = projectIdOfRef(arg.projectRef)
          if (projectId === null) {
            return {
              ok: false,
              code: STEWARD_RPC_ERROR_CODES.unknownRef,
              message: unknownRefMessage('project', arg.projectRef)
            }
          }
          if (arg.action === 'pause-project') {
            input.store.setProjectAutoPauseUntil(projectId, arg.until, 'paused by a person')
            audit(
              projectId,
              caller,
              `pause-project until ${String(arg.until)}`,
              'paused by a person'
            )
          } else {
            input.store.setProjectAutoPauseUntil(projectId, null, null)
            audit(projectId, caller, 'resume-project', 'resumed by a person')
          }
          emitStewardChanged('project', projectId)
          return { ok: true }
        }
      }
    },

    dispose(): void {
      // The store outlives this gateway (boot owns it); `dispose` only detaches the answers.
      installStewardRemoteGateway(null)
    }
  }
}
