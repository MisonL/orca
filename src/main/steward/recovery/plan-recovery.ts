import { statSync } from 'node:fs'
import {
  resolveStartupShell,
  tokenizeStartupCommand
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import { TERMINAL_RUN_STATES } from '../ledger/run-states'
import type { StewardRun } from '../ledger/types'

/** The flag recovery owns: a fresh launch never records it, recovery appends exactly one. */
export const RESUME_FLAG = '--resume'

/** What Orca runs when the ledger holds no command for a run (recorded before v3, or left empty). */
const FALLBACK_AGENT_COMMAND = 'claude'

/**
 * What recovery should do for one run.
 * - `resume`: relaunch the same provider session from the recorded recipe.
 * - `restart`: relaunch without a session (there is none to resume) from the same recipe.
 * - `needs-human`: nothing safe to do; a person has to look.
 */
export type RecoveryAction =
  | {
      runId: string
      kind: 'resume'
      argv: string[]
      cwd: string
      env: Record<string, string>
    }
  | {
      runId: string
      kind: 'restart'
      reason: string
      argv: string[]
      cwd: string
      env: Record<string, string>
    }
  | { runId: string; kind: 'needs-human'; reason: string }

/**
 * Plan recovery for the runs the ledger still holds open, in the order given.
 *
 * argv is composed here from the recorded recipe (`agentCommand` + `agentArgs` + `--resume`), never
 * replayed from `launchCommand`: a fresh launch is recorded without `--resume`, and its display
 * command is not an argv vector.
 */
export function planRecovery(runs: readonly StewardRun[]): RecoveryAction[] {
  const actions: RecoveryAction[] = []
  for (const run of runs) {
    if (TERMINAL_RUN_STATES.has(run.state)) {
      // A terminal run is never planned again: `needs-human` waits for a person, and the others
      // have already recorded how they ended.
      continue
    }
    const args = splitAgentArgs(run.agentArgs)
    if (!args.ok) {
      // Never launch with a partial argument vector: a missing `--append-system-prompt a b` would
      // silently change what the agent was asked to do.
      actions.push({
        runId: run.id,
        kind: 'needs-human',
        reason: `agent-args-unparseable: ${args.error}`
      })
      continue
    }
    const base = [run.agentCommand || FALLBACK_AGENT_COMMAND, ...args.tokens]
    if (!isUsableDirectory(run.cwd)) {
      actions.push({ runId: run.id, kind: 'needs-human', reason: 'cwd-missing' })
      continue
    }
    if (run.providerSessionId !== null) {
      actions.push({
        runId: run.id,
        kind: 'resume',
        argv: [...base, RESUME_FLAG, run.providerSessionId],
        cwd: run.cwd,
        env: { ...run.agentEnv }
      })
      continue
    }
    actions.push({
      runId: run.id,
      kind: 'restart',
      reason: 'no-provider-session',
      // A recorded recipe may carry `--resume` of its own; without a session to resume it can only
      // fail, so the restart drops every copy.
      argv: withoutResumeArgv(base)?.argv ?? base,
      cwd: run.cwd,
      env: { ...run.agentEnv }
    })
  }
  return actions
}

export type SplitAgentArgs = { ok: true; tokens: string[] } | { ok: false; error: string }

/**
 * Split the recorded `agentArgs` into argv entries with the same tokenizer the launcher uses to
 * parse a recipe, so quoting round-trips: `--append-system-prompt "a b"` stays one entry, `''`
 * stays one empty entry, and an unclosed quote is reported instead of being guessed at.
 * Shells differ per platform, so the dialect follows the host.
 */
export function splitAgentArgs(agentArgs: string): SplitAgentArgs {
  const trimmed = agentArgs.trim()
  if (!trimmed) {
    return { ok: true, tokens: [] }
  }
  const tokenized = tokenizeStartupCommand(trimmed, resolveStartupShell(process.platform))
  if (!tokenized.ok) {
    return { ok: false, error: tokenized.error }
  }
  return { ok: true, tokens: tokenized.tokens }
}

export type ResumeStrip = { argv: string[]; removed: number }

/**
 * Every `--resume` and the value after it, removed from anywhere in argv. Recovery strips resume
 * args both for its own restart fallback and for a recorded recipe that already had some, so it
 * scans the whole vector instead of only the tail. Null when nothing was stripped.
 */
export function withoutResumeArgv(argv: readonly string[]): ResumeStrip | null {
  const stripped: string[] = []
  let removed = 0
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== RESUME_FLAG) {
      stripped.push(argv[index])
      continue
    }
    removed += 1
    // The flag always takes one value; skip it when present, so `--resume` alone is still removed.
    if (index + 1 < argv.length) {
      index += 1
    }
  }
  return removed === 0 ? null : { argv: stripped, removed }
}

/** A cwd that cannot be entered cannot be spawned in; an unreadable path is as good as absent. */
function isUsableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
