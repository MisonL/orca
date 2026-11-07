/**
 * What clicking a native notification should do, decided without Electron.
 *
 * The old gate attached a click handler only when the notification named a worktree or a pane. A
 * steward decision has neither — it is about the queue for the person, not about a terminal — so the
 * gate has to answer "which route" instead of "is there a worktree".
 */
import type { NotificationDispatchRequest } from '../../shared/notification-settings-types'
import { getRepoIdFromWorktreeId } from '../../shared/worktree/id'
import { parsePaneKey } from '../../shared/workspace-layout/stable-pane-id'

type PaneTarget = ReturnType<typeof parsePaneKey>

export type NotificationClickTarget =
  /** §6.5: open the steward on 待你拍板. Carries no workspace, by construction. */
  | { kind: 'steward' }
  /** Reveal the workspace and, when the notification named one, the pane or structured chat. */
  | {
      kind: 'worktree'
      worktreeId: string
      repoId: string | null
      paneTarget: PaneTarget
      chatTarget: PaneTarget
    }

/** `null` means the notification has no destination: no click handler is attached at all. */
export function resolveNotificationClickTarget(
  args: NotificationDispatchRequest
): NotificationClickTarget | null {
  if (args.source === 'steward-decision') {
    return { kind: 'steward' }
  }
  const worktreeId = args.worktreeId
  if (!worktreeId) {
    return null
  }
  const paneTarget = args.paneKey ? parsePaneKey(args.paneKey) : null
  // Structured chat keys have synthetic leaves; reveal their unified tab instead of a nonexistent PTY pane.
  const chatTarget = args.surface === 'agent-session' ? paneTarget : null
  // Repo-less folder/floating workspaces still bind clicks through their pane target.
  const repoId = worktreeId.includes('::') ? getRepoIdFromWorktreeId(worktreeId) : null
  if (repoId === null && paneTarget === null) {
    return null
  }
  return { kind: 'worktree', worktreeId, repoId, paneTarget, chatTarget }
}
