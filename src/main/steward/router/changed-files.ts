import { gitNulFields, readGitText } from './git-evidence'

/**
 * The change set one run produced, from its base commit to now (design §2.3): three sources, merged
 * and deduplicated, because M3 does not commit for the worker and no one source sees everything.
 * A deleted path is a change too — deleting source is an outcome — so no status letter filters it.
 */

/** Where a run's own bookkeeping lives in its worktree: the report the worker writes is not a change. */
export const STEWARD_WORKTREE_DIR = '.orca/steward/'

/** Repo-relative, posix-separated: one spelling on Windows and macOS, for the judge to compare. */
function toRepoPath(path: string): string {
  return path.replace(/\\/g, '/')
}

/**
 * `git status --porcelain=v1 -z -uall`: worktree and index modifications plus every untracked file
 * (not the collapsed directories a plain `status` prints). `-z` means git neither quotes nor escapes
 * a path (a rename is `XY <old>\0<new>\0`), so a path with spaces or non-ASCII text is read as it is.
 */
function statusPaths(output: string): string[] {
  const fields = gitNulFields(output)
  const paths: string[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    // `XY <path>`: two status columns, then one space.
    const status = field.slice(0, 2)
    paths.push(field.slice(3))
    // A rename or copy names its source in the next field; moving source is changing it.
    if (status.includes('R') || status.includes('C')) {
      const source = fields[index + 1]
      if (source !== undefined) {
        paths.push(source)
        index += 1
      }
    }
  }
  return paths.filter((path) => path.length > 0)
}

/** A run's change set, and whether every source of it could be read. */
export type ChangedFiles = {
  /** Repo-relative, posix-separated, deduplicated; whatever could be read. */
  paths: string[]
  /**
   * `true` when at least one of the three reads failed. `paths` is then what the other reads gave —
   * an incomplete change set is reported as incomplete, never as "nothing changed".
   */
  unreadable: boolean
}

/**
 * The run's change set: status, `base..HEAD` and the untracked list, deduplicated in that order.
 * Everything git prints is relative to `cwd`, so a run in a subdirectory of its repository answers
 * with paths relative to that subdirectory, and the steward's own directory is excluded — the
 * worker's report is the evidence about the run, never a change the run produced.
 */
export async function collectChangedFiles(cwd: string, baseSha: string): Promise<ChangedFiles> {
  // The range is a single argument (`<base>..HEAD`): git rejects a base and a range as two.
  // `--no-renames` names both ends of a move (a delete and an add) instead of collapsing them to
  // the new path: moving source is changing it, and the old path is part of what the run did.
  const committed = await readGitText(cwd, [
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    `${baseSha}..HEAD`,
    '--'
  ])
  // The fallback: untracked files `status -uall` could still omit (a nested repository, for one).
  const untracked = await readGitText(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])
  const status = await readGitText(cwd, ['status', '--porcelain=v1', '-z', '-uall'])
  const paths = new Set([
    ...statusPaths(status.text),
    ...gitNulFields(committed.text),
    ...gitNulFields(untracked.text)
  ])
  return {
    paths: [...paths].map(toRepoPath).filter((path) => !isStewardBookkeeping(path)),
    unreadable: !committed.ok || !untracked.ok || !status.ok
  }
}

/** Whether a repo-relative path is the steward's own report directory at this cwd. */
function isStewardBookkeeping(path: string): boolean {
  return path === STEWARD_WORKTREE_DIR.slice(0, -1) || path.startsWith(STEWARD_WORKTREE_DIR)
}
