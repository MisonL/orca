import { gitPathLines, runGitText } from './git-evidence'

/**
 * The change set one run produced, from its base commit to now (design §2.3): three sources, merged
 * and deduplicated, because M3 does not commit for the worker and no one source sees everything.
 * A deleted path is a change too — deleting source is an outcome — so no status letter filters it.
 */

/** Repo-relative, posix-separated: one spelling on Windows and macOS, for the judge to compare. */
function toRepoPath(path: string): string {
  return path.replace(/\\/g, '/')
}

/**
 * `git status --porcelain -uall`: worktree and index modifications plus every untracked file (not
 * the collapsed directories a plain `status` prints). A rename (`XY old -> new`) contributes both
 * ends — moving source is changing it.
 */
function statusPaths(output: string): string[] {
  return output.split('\n').flatMap((line) => {
    // `XY <path>`, or `XY <old> -> <new>`: two status columns, then one space.
    const path = line.slice(3)
    if (path === '') {
      return []
    }
    const arrow = path.indexOf(' -> ')
    // git quotes a path with unusual characters; that spelling is not the path the judge compares.
    return (arrow === -1 ? [path] : [path.slice(0, arrow), path.slice(arrow + 4)]).filter(
      (entry) => !entry.startsWith('"')
    )
  })
}

/** The run's change set: status, `base..HEAD` and the untracked list, deduplicated in that order. */
export function collectChangedFiles(cwd: string, baseSha: string): string[] {
  // The range is a single argument (`<base>..HEAD`): git rejects a base and a range as two.
  const committed = runGitText(cwd, ['diff', '--name-only', `${baseSha}..HEAD`])
  // The fallback: untracked files `status -uall` could still omit (a nested repository, for one).
  const untracked = runGitText(cwd, ['ls-files', '--others', '--exclude-standard'])
  const status = runGitText(cwd, ['status', '--porcelain', '-uall'])
  const paths = new Set([
    ...statusPaths(status),
    ...gitPathLines(committed),
    ...gitPathLines(untracked)
  ])
  return [...paths].map(toRepoPath)
}
