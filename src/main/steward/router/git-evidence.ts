import { runProcess } from '@orca/process-host'

/**
 * The git reads the evidence chain makes (design §2.3). Asynchronous: these run on the router's
 * judgment path inside the main process, where a synchronous launch would freeze every window while
 * git reads a large repository. Started through `runProcess`, which pins `windowsHide`, refuses
 * `shell: true` and resolves Windows `.cmd` shims (docs/agents-md-refs/cross-platform-support.md); a
 * non-zero exit, a spawn error or a timeout is answered as empty output rather than thrown — a cwd
 * that is not a repository is a fact about the run, not a failure of collecting its evidence.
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

/** What one git read answered: its output, and whether git actually answered. */
export type GitRead = { ok: true; text: string } | { ok: false; text: '' }

/**
 * Run `git <args>` in `cwd`. A failure (spawn error, non-zero exit, timeout, output over the cap) is
 * `ok: false` with no text: the caller can still use what other reads gave it, and say what was lost.
 */
export async function readGitText(cwd: string, args: string[]): Promise<GitRead> {
  try {
    const result = await runProcess({
      program: 'git',
      args,
      cwd,
      env: gitEvidenceEnv(),
      timeoutMs: GIT_TIMEOUT_MS,
      // `runProcess` rejects past this cap rather than reporting truncation.
      maxOutputBytes: GIT_MAX_BYTES
    })
    return result.code === 0 && !result.timedOut
      ? { ok: true, text: result.stdout }
      : { ok: false, text: '' }
  } catch {
    return { ok: false, text: '' }
  }
}

/** The text of one git read, or the empty string when it failed. */
export async function runGitText(cwd: string, args: string[]): Promise<string> {
  return (await readGitText(cwd, args)).text
}

/** NUL-separated fields of a `-z` git listing (status, name-only, ls-files), empties dropped. */
export function gitNulFields(output: string): string[] {
  return output.split('\0').filter((field) => field.length > 0)
}

/**
 * `git rev-parse HEAD` in `cwd`, or the empty string when nothing can be read (not a repository).
 * `ok: false` says git could not answer at all — a cwd outside any repository is such an answer.
 */
export async function readResultSha(cwd: string): Promise<GitRead> {
  const read = await readGitText(cwd, ['rev-parse', 'HEAD'])
  const sha = read.text.trim()
  return read.ok && sha !== '' ? { ok: true, text: sha } : { ok: false, text: '' }
}

/** `readResultSha` as text only: empty when nothing can be read. */
export async function resultSha(cwd: string): Promise<string> {
  return (await readResultSha(cwd)).text
}
