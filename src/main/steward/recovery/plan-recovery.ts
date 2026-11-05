import { statSync } from 'node:fs'
import {
  resolveStartupShell,
  tokenizeStartupCommand
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import type { RunState, StewardRun } from '../ledger/types'

/** The flag recovery owns: a fresh launch never records it, recovery appends exactly one. */
export const RESUME_FLAG = '--resume'

/** argv[0] per recorded agent. Kept explicit so a new agent must name its binary instead of inheriting one. */
const AGENT_COMMANDS: Record<StewardRun['agent'], string> = { claude: 'claude' }

/**
 * States that end a run. A terminal run is never planned back into the queue: `needs-human` waits
 * for a person, and the rest have already reported how they ended.
 */
const TERMINAL_STATES: ReadonlySet<RunState> = new Set([
  'finished',
  'failed',
  'needs-human',
  'archived'
])

/**
 * What recovery should do for one run.
 * - `resume`: relaunch the same provider session from the recorded recipe.
 * - `restart`: relaunch without a session (there is none to resume) from the same recipe.
 * - `needs-human`: nothing safe to do; a person has to look.
 */
export type RecoveryAction =
  | { runId: string; kind: 'resume'; argv: string[]; cwd: string }
  | { runId: string; kind: 'restart'; reason: string; argv: string[]; cwd: string }
  | { runId: string; kind: 'needs-human'; reason: string }

/**
 * Plan recovery for the runs the ledger still holds open, in the order given.
 *
 * argv is composed here, from `agent` + `agentArgs`, never replayed from `launchCommand`: a fresh
 * launch is recorded without `--resume`, and its display command is not an argv vector.
 */
export function planRecovery(runs: readonly StewardRun[]): RecoveryAction[] {
  const actions: RecoveryAction[] = []
  for (const run of runs) {
    if (TERMINAL_STATES.has(run.state)) {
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
    const base = [AGENT_COMMANDS[run.agent], ...args.tokens]
    if (!isUsableDirectory(run.cwd)) {
      actions.push({ runId: run.id, kind: 'needs-human', reason: 'cwd-missing' })
      continue
    }
    if (run.providerSessionId !== null) {
      actions.push({
        runId: run.id,
        kind: 'resume',
        argv: [...base, RESUME_FLAG, run.providerSessionId],
        cwd: run.cwd
      })
      continue
    }
    actions.push({
      runId: run.id,
      kind: 'restart',
      reason: 'no-provider-session',
      argv: base,
      cwd: run.cwd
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

/**
 * The same argv with recovery's trailing `--resume <id>` removed, or null when there is none to
 * remove. Used for the restart fallback: a session that will not resume can still start fresh.
 */
export function withoutResumeArgv(argv: readonly string[]): string[] | null {
  if (argv.at(-2) !== RESUME_FLAG) {
    return null
  }
  return argv.slice(0, -2)
}

/** A cwd that cannot be entered cannot be spawned in; an unreadable path is as good as absent. */
function isUsableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
