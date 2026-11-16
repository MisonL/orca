/**
 * Wire schemas for the steward's six RPC methods (M4 design §6.4, C-M4-18).
 *
 * They live in `shared/` because the paired web client sends with the same types, and they are
 * Zod schemas rather than hand-written guards so that the dispatcher's own parse is the first line:
 * a params object that fails here never reaches the gateway (in the host or, under the test
 * dispatcher, anywhere at all). Semantic rules a shape cannot express — a ref that names nothing, a
 * `targetId` that is not a card — stay in the gateway and in the method module, which is where the
 * ledger is.
 */
import { z } from 'zod'

export const StewardRemoteReadParams = z.object({
  sinceAt: z.number().finite().optional(),
  limit: z.number().int().positive().optional()
})

/** `redo-output`'s feedback is human free text that reaches the next worker's prompt: 2 KB (§6.2). */
export const STEWARD_REMOTE_FEEDBACK_MAX = 2_048

/** The card handle: `event:<id>`. A decision id is not a card and is refused by the shape. */
export const StewardRemoteHumanActionParams = z.object({
  action: z.enum([
    'approve-dispatch-once',
    'reject-dispatch',
    'accept-output',
    'redo-output',
    'acknowledge',
    'retry-once',
    'stop-run'
  ]),
  targetId: z.string().regex(/^event:\d+$/),
  feedback: z.string().max(STEWARD_REMOTE_FEEDBACK_MAX).optional()
})

/** `'ref-' + 22 bytes base64url`, the only identity a paired client ever sees for a project. */
const ProjectRef = z.string().regex(/^ref-[A-Za-z0-9_-]{30,}$/)

export const StewardRemoteControlParams = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('pause-project'),
    projectRef: ProjectRef,
    until: z.number().finite()
  }),
  z.object({ action: z.literal('resume-project'), projectRef: ProjectRef }),
  z.object({ action: z.literal('pause-global'), until: z.number().finite() }),
  z.object({ action: z.literal('resume-global') })
])

export type StewardRemoteHumanActionParamsType = z.output<typeof StewardRemoteHumanActionParams>
export type StewardRemoteControlParamsType = z.output<typeof StewardRemoteControlParams>
