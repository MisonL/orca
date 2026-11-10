import { execFileSync } from 'node:child_process'

/**
 * The git reads the evidence chain makes (design §2.3). Synchronous on purpose: collecting one run's
 * change set is a handful of quick reads at run end, not a hot path worth a worker thread. Always a
 * real process started without a shell (no `shell: true`, no command string), at most a megabyte of
 * output, and a non-zero exit answered as empty text rather than thrown — a cwd that is not a
 * repository is a fact about the run, not a failure of collecting its evidence.
 */

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BYTES = 1024 * 1024

/**
 * git's environment for the evidence reads. `GIT_EDITOR` is pinned: the ambient one can be a
 * multi-word command (`code --wait`), which git's builtin parsing of the environment refuses as an
 * invalid diff option — and none of these reads ever opens an editor.
 */
function gitEvidenceEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  if (/\s/.test(env.GIT_EDITOR ?? '')) {
    env.GIT_EDITOR = 'true'
  }
  return env
}

/** Run `git <args>` in `cwd`; empty text for any failure (spawn error, non-zero exit, timeout). */
export function runGitText(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd,
      // Why: `status` would otherwise take the index lock the author's own Git may be holding.
      env: gitEvidenceEnv(),
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BYTES,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    return ''
  }
}

/** The paths git printed, one per line, kept as git printed them (spaces and all). */
export function gitPathLines(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
}

/** `git rev-parse HEAD` in `cwd`, or the empty string when nothing can be read (not a repository). */
export function resultSha(cwd: string): string {
  return runGitText(cwd, ['rev-parse', 'HEAD']).trim()
}
