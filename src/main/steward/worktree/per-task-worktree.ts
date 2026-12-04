import { existsSync, mkdirSync, realpathSync, rmSync, statfsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * One workspace per task (M4 §7): two attempts of the same task share one, and two tasks of one
 * project never share one. A project whose workspace is a git checkout gets a real `git worktree` on
 * its own branch (`steward/<taskId 短哈希>`), based on the checkout's current branch unless the
 * caller names another. Anything else gets a plain directory under `runs/<taskId>/`, because nothing
 * tracks changes there — the output is handed back as a patch beside it.
 *
 * Nothing here merges: a finished branch is the person's to merge, and a patch is theirs to apply.
 * Nothing here deletes a workspace blindly either — one goes away only when asked, and disk pressure
 * is reported, never silently corrected (§7: 提示、不静默删).
 */

/** A task's workspace: where the worker runs, what to call it, and what to hand back at the end. */
export type TaskWorkspace = {
  /** The directory the worker's terminal starts in. */
  cwd: string
  /** The branch name for a git project, the directory name otherwise. */
  label: string
  kind: 'git-worktree' | 'directory'
}

/** Where a workspace lives and what it is based on. `base` names a commit-ish, never a file. */
export type TaskWorkspaceRequest = {
  /** The project's own checkout: a git repository's root, or the directory the project runs in. */
  projectPath: string
  taskId: string
  /** A branch, tag or commit the new worktree starts from; the checkout's current branch otherwise. */
  base?: string
}

/** What creating a workspace answers: the workspace, or why it was not created. */
export type TaskWorkspaceResult =
  | { ok: true; workspace: TaskWorkspace }
  | { ok: false; reason: 'directory-failed' | 'git-failed'; detail: string }

/** How this module talks to git: given a directory and arguments, what it answered. */
export type GitRunner = (
  cwd: string,
  args: string[]
) => Promise<{ ok: true; text: string } | { ok: false; text: string }>

/**
 * The directory a git project's per-task worktrees live in, **beside** the checkout, never inside it.
 * A worktree inside the repository it branches from is visible to the worker as untracked files, gets
 * caught by `git add -A`, and is copied by every build that walks the tree — none of which is what §7
 * isolates. The project's own name keeps two checkouts of the same directory name apart.
 */
export function worktreesRoot(projectPath: string): string {
  return join(dirname(projectPath), `${basename(projectPath)}.steward`, 'worktrees')
}

/** The directory a non-git project's per-task runs live in. */
export function runsRoot(projectPath: string): string {
  return join(projectPath, '.orca', 'steward', 'runs')
}

/** The patch a non-git task's output is packed into. */
export function patchPath(projectPath: string, taskId: string): string {
  return join(projectPath, '.orca', 'steward', 'patches', `${taskId}.patch`)
}

/**
 * The branch one task runs on: `steward/<short>` where `short` is the task id's own first eight
 * characters. A task id is a uuid, so the prefix is unique in practice and short enough to read in a
 * merge list; the full id stays in the ledger, which is where a person finds it.
 */
export function stewardBranch(taskId: string): string {
  return `steward/${taskId.slice(0, 8)}`
}

/** A stable directory name for a task, safe on a case-insensitive file system. */
export function taskDirectoryName(taskId: string): string {
  return taskId.replaceAll(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * The workspace one task runs in, created when absent. Idempotent: a repeat for the same task answers
 * the same workspace instead of failing on a branch that already exists — a retry restarts in the
 * directory the previous attempt was working in (§7), which is also how its `attemptOf` chain reads.
 */
export async function ensureTaskWorkspace(
  request: TaskWorkspaceRequest,
  git: GitRunner
): Promise<TaskWorkspaceResult> {
  const toplevel = await repositoryRoot(request.projectPath, git)
  if (toplevel === null) {
    return directoryWorkspace(request)
  }
  const cwd = join(worktreesRoot(toplevel), taskDirectoryName(request.taskId))
  const branch = stewardBranch(request.taskId)
  if (existsSync(cwd)) {
    return { ok: true, workspace: { cwd, label: branch, kind: 'git-worktree' } }
  }
  mkdirSync(dirname(cwd), { recursive: true })
  const base = request.base ?? (await currentBranch(toplevel, git))
  const created = await git(toplevel, ['worktree', 'add', '-q', '-b', branch, cwd, base])
  if (created.ok) {
    return { ok: true, workspace: { cwd, label: branch, kind: 'git-worktree' } }
  }
  // A branch left behind by an earlier attempt whose worktree was removed by hand: attach to it
  // rather than declare the task unstartable.
  const attached = await git(toplevel, ['worktree', 'add', '-q', cwd, branch])
  return attached.ok
    ? { ok: true, workspace: { cwd, label: branch, kind: 'git-worktree' } }
    : { ok: false, reason: 'git-failed', detail: created.text }
}

/**
 * Remove a task's workspace when its work is abandoned (§7). A git worktree goes through
 * `git worktree remove` so the repository's own bookkeeping follows; the branch is kept, because a
 * person who abandons a task may still want the code it produced. A directory workspace is removed
 * with its patch, which nothing else reads once the task is abandoned.
 */
export async function removeTaskWorkspace(
  request: Pick<TaskWorkspaceRequest, 'projectPath' | 'taskId'>,
  git: GitRunner
): Promise<{ removed: boolean; detail?: string }> {
  const toplevel = await repositoryRoot(request.projectPath, git)
  if (toplevel !== null) {
    const cwd = join(worktreesRoot(toplevel), taskDirectoryName(request.taskId))
    if (!existsSync(cwd)) {
      return { removed: false }
    }
    const removed = await git(toplevel, ['worktree', 'remove', '--force', cwd])
    return removed.ok ? { removed: true } : { removed: false, detail: removed.text }
  }
  const cwd = join(runsRoot(request.projectPath), taskDirectoryName(request.taskId))
  if (!existsSync(cwd)) {
    return { removed: false }
  }
  rmSync(cwd, { recursive: true, force: true })
  const patch = patchPath(request.projectPath, request.taskId)
  if (existsSync(patch)) {
    rmSync(patch, { force: true })
  }
  return { removed: true }
}

/**
 * Whether the volume a project lives on has less free space than the soft warning line. The answer is
 * a hint for the person, never a reason to delete anything: §7 says pressure is reported, and only a
 * person decides what goes. An unreadable figure is not a warning — an unknown is not a fact.
 */
export function diskPressure(
  projectPath: string,
  softLimitBytes = 2 * 1024 ** 3
): { warning: boolean; freeBytes: number } {
  try {
    const stats = statfsSync(projectPath)
    const freeBytes = Number(stats.bavail) * stats.bsize
    return { warning: freeBytes < softLimitBytes, freeBytes }
  } catch {
    return { warning: false, freeBytes: -1 }
  }
}

/**
 * A one-line summary of a branch's changes against its base, for the outcomes list (§7: diff 摘要).
 * Empty when git cannot answer or when nothing changed: an empty summary is "no changes", never an
 * invented figure.
 */
export async function diffSummary(cwd: string, base: string, git: GitRunner): Promise<string> {
  const shortstat = await git(cwd, ['diff', '--shortstat', `${base}...HEAD`])
  return shortstat.ok ? shortstat.text.trim() : ''
}

/**
 * The checkout's own top level, or null when `projectPath` is not a repository root. A directory
 * merely inside someone else's checkout is not a project of its own: its work would land in a
 * worktree that checkout owns, which is not what §7 isolates.
 */
async function repositoryRoot(projectPath: string, git: GitRunner): Promise<string | null> {
  const probe = await git(projectPath, ['rev-parse', '--show-toplevel'])
  const toplevel = probe.ok ? probe.text.trim() : ''
  if (toplevel === '' || realPathOf(toplevel) !== realPathOf(projectPath)) {
    return null
  }
  return toplevel
}

/** Both spellings of a path, so `/var` and `/private/var` compare equal on macOS. */
function realPathOf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The branch a checkout currently has; `HEAD` when it is detached, which `worktree add` still accepts. */
async function currentBranch(toplevel: string, git: GitRunner): Promise<string> {
  const branch = await git(toplevel, ['symbolic-ref', '--short', '-q', 'HEAD'])
  return branch.ok && branch.text.trim() !== '' ? branch.text.trim() : 'HEAD'
}

/** The directory workspace: a plain `runs/<taskId>/` beside the project, plus the patch it produces. */
function directoryWorkspace(request: TaskWorkspaceRequest): TaskWorkspaceResult {
  const cwd = join(runsRoot(request.projectPath), taskDirectoryName(request.taskId))
  try {
    mkdirSync(cwd, { recursive: true })
  } catch (error) {
    return { ok: false, reason: 'directory-failed', detail: String(error) }
  }
  return {
    ok: true,
    workspace: { cwd, label: taskDirectoryName(request.taskId), kind: 'directory' }
  }
}
