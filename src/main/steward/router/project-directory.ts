/**
 * Where a project's files live (M4 §7). A git worktree id is `<repoId>::<absolute path>` and carries
 * its own directory; a folder workspace id is `folder:<workspace id>` and carries none, so the host
 * that knows the folder must supply the lookup. This module is the one place both shapes are read:
 * the drafter's cwd and the dispatcher's workspace both come through it, and the smoke that first
 * opened the C-M4-21 gate showed the two disagreeing on folder projects.
 */
import { isAbsolute } from 'node:path'
import type { LedgerStore } from '../ledger/store'

/** The folder lookup a host supplies. A host without one cannot place a folder project. */
export type FolderPathLookup = (folderWorkspaceId: string) => string | null

const FOLDER_PREFIX = 'folder:'

/** The directory a worktree id names, or null when this host cannot answer for it. */
export function projectDirectoryOf(
  worktreeId: string,
  folderPathOf?: FolderPathLookup
): string | null {
  if (worktreeId.startsWith(FOLDER_PREFIX)) {
    const folderWorkspaceId = worktreeId.slice(FOLDER_PREFIX.length)
    // A resolver's answer is a directory, and only an absolute one: a relative path made of the id
    // would be joined under whatever cwd this process happens to have.
    const answered = folderWorkspaceId === '' ? null : (folderPathOf?.(folderWorkspaceId) ?? null)
    return answered === null || !isAbsolute(answered) ? null : answered
  }
  // The first `::`, not the last: the repo id on its left is an opaque id that never contains one,
  // while the path on its right may.
  const separator = worktreeId.indexOf('::')
  return separator === -1 || separator === worktreeId.length - 2
    ? null
    : worktreeId.slice(separator + 2)
}

/** The directory a ledger project runs in, read from its row and resolved like `projectDirectoryOf`. */
export function projectCwdOf(
  store: LedgerStore,
  projectId: string,
  folderPathOf?: FolderPathLookup
): string | null {
  const worktreeId = store.getProject(projectId)?.worktreeId
  return worktreeId === undefined ? null : projectDirectoryOf(worktreeId, folderPathOf)
}

/** The one row shape both hosts' profile stores expose for a folder workspace. */
export type FolderWorkspaceRow = {
  id: string
  folderPath: string
  connectionId?: string | null
}

/**
 * A lookup over the profile's folder rows, read on every call so a folder renamed, moved or removed
 * between dispatches is answered as it is now. A folder whose path lives on another host is not this
 * machine's to place — the PTY would run here against a path only the remote machine has.
 */
export function folderLookupOf(rows: () => readonly FolderWorkspaceRow[]): FolderPathLookup {
  return (folderWorkspaceId) => {
    const folder = rows().find((candidate) => candidate.id === folderWorkspaceId)
    return folder === undefined || folder.connectionId != null ? null : folder.folderPath
  }
}
