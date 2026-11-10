import { runProcessSync } from '@orca/process-host'

/**
 * The git reads the evidence chain makes (design §2.3). Synchronous on purpose: collecting one run's
 * change set is a handful of quick reads at run end, not a hot path worth a worker thread. Started
 * through `runProcessSync`, which pins `windowsHide`, refuses `shell: true` and resolves Windows
 * `.cmd` shims (docs/agents-md-refs/cross-platform-support.md); a non-zero exit, a spawn error or a
 * timeout is answered as empty output rather than thrown — a cwd that is not a repository is a fact
 * about the run, not a failure of collecting its evidence.
 */

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BYTES = 16 * 1024 * 1024

/**
 * git's environment for the evidence reads: never take the index lock the author's own Git may hold,
 * and never open an editor (these reads do not need one; the ambient `GIT_EDITOR` or `GIT_ASKPASS`
 * can be interactive). `runProcessSync` hands `env` to the child verbatim, so a copy is passed.
 */
function gitEvidenceEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'true', GIT_ASKPASS: 'true' }
}

/** Run `git <args>` in `cwd`; empty output for any failure (spawn error, non-zero exit, timeout). */
export function runGitText(cwd: string, args: string[]): string {
  try {
    const result = runProcessSync({
      program: 'git',
      args,
      cwd,
      env: gitEvidenceEnv(),
      timeoutMs: GIT_TIMEOUT_MS,
      // `runProcessSync` throws ENOBUFS past this cap rather than reporting truncation.
      maxOutputBytes: GIT_MAX_BYTES
    })
    return result.code === 0 && !result.timedOut ? result.stdout : ''
  } catch {
    return ''
  }
}

/** NUL-separated fields of a `-z` git listing (status, name-only, ls-files), empties dropped. */
export function gitNulFields(output: string): string[] {
  return output.split('\0').filter((field) => field.length > 0)
}

/** `git rev-parse HEAD` in `cwd`, or the empty string when nothing can be read (not a repository). */
export function resultSha(cwd: string): string {
  return runGitText(cwd, ['rev-parse', 'HEAD']).trim()
}
