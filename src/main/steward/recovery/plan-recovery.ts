import { statSync } from 'node:fs'
import {
  resolveStartupShell,
  tokenizeStartupCommand
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import {
  argvCarriesBypass,
  withoutBypassFlags,
  type PermissionLevel
} from '../ledger/permission-level'
import { TERMINAL_RUN_STATES } from '../ledger/run-states'
import type { StewardRun } from '../ledger/types'

/** The flag recovery owns: a fresh launch never records it, recovery appends exactly one. */
export const RESUME_FLAG = '--resume'

/** The joined spelling of the same flag: `--resume=<id>` is one token that carries its value. */
const RESUME_FLAG_EQUALS = `${RESUME_FLAG}=`

/** What Orca runs when the ledger holds no command for a run (recorded before v3, or left empty). */
const FALLBACK_AGENT_COMMAND = 'claude'

/**
 * A recorded full-access recipe that recovery will start at a stricter level than it was recorded
 * at. Spec §12: recovery takes the stricter of the recorded level and the project's level now, so an
 * old recipe cannot replay a bypass the project has since been moved out of.
 */
export type PermissionDowngrade = {
  /** The level the recipe was recorded at: only a full-access launch carries a bypass flag. */
  recorded: 'full'
  /** The project's level now, which the recovery obeys. */
  effective: Exclude<PermissionLevel, 'full'>
  /** The bypass flags removed from argv to get there. */
  removed: string[]
}

/** The level in force for a run now, as the caller (boot) resolves it from the run's project. */
export type CurrentPermissionLevel = (run: StewardRun) => PermissionLevel

/**
 * What recovery should do for one run.
 * - `resume`: relaunch the same provider session from the recorded recipe.
 * - `restart`: relaunch without a session (there is none to resume) from the same recipe.
 * - `needs-human`: nothing safe to do; a person has to look.
 *
 * `worktreeId` is the workspace the run belongs to, so the terminal comes back in the right pane
 * rather than in whatever the window happens to be showing. Empty means the ledger never recorded
 * one (a run from before the column existed) and the sink must fall back.
 *
 * `permissionDowngrade` is present only when the recipe carried a bypass flag the project is no
 * longer allowed to use; the argv in the action is already the stripped one.
 */
export type RecoveryAction =
  | {
      runId: string
      kind: 'resume'
      worktreeId: string
      argv: string[]
      cwd: string
      env: Record<string, string>
      permissionDowngrade?: PermissionDowngrade
    }
  | {
      runId: string
      kind: 'restart'
      reason: string
      worktreeId: string
      argv: string[]
      cwd: string
      env: Record<string, string>
      permissionDowngrade?: PermissionDowngrade
    }
  | { runId: string; kind: 'needs-human'; reason: string }

/**
 * Plan recovery for the runs the ledger still holds open, in the order given.
 *
 * Base argv comes from the recorded recipe, never from `launchCommand` (a display string that is
 * also recorded without `--resume`). The ledger records `agentCommand` as the whole command line —
 * `claude '--dangerously-skip-permissions'` — while `agentArgs` repeats that same flag set, so a
 * recorded command is tokenized and used on its own; appending `agentArgs` would launch with every
 * flag twice. Only a ledger row that recorded no command falls back to `claude` + `agentArgs`.
 *
 * `currentLevelFor` is the project's permission level right now. A recorded recipe that carried a
 * bypass flag is stripped back to the stricter of the two (spec §12) — replaying full access that
 * the project has since been moved out of is exactly what a recorded argv must not be allowed to do,
 * and nobody is watching during a boot to confirm it. Only a flag the recipe already had is ever
 * removed: recovery never adds a permission flag the launch did not carry.
 */
export function planRecovery(
  runs: readonly StewardRun[],
  currentLevelFor: CurrentPermissionLevel = () => 'standard'
): RecoveryAction[] {
  const actions: RecoveryAction[] = []
  for (const run of runs) {
    if (TERMINAL_RUN_STATES.has(run.state)) {
      // A terminal run is never planned again: `needs-human` waits for a person, and the others
      // have already recorded how they ended.
      continue
    }
    const base = baseArgv(run)
    if (!base.ok) {
      // Never launch with a partial argv: dropping `--append-system-prompt a b` would silently
      // change what the agent was asked to do, and an unparseable command has no binary at all.
      actions.push({ runId: run.id, kind: 'needs-human', reason: base.reason })
      continue
    }
    if (!isUsableDirectory(run.cwd)) {
      actions.push({ runId: run.id, kind: 'needs-human', reason: 'cwd-missing' })
      continue
    }
    const allowed = atCurrentPermissionLevel(base.argv, currentLevelFor(run))
    if (run.providerSessionId !== null) {
      actions.push({
        runId: run.id,
        kind: 'resume',
        worktreeId: run.worktreeId,
        argv: [...allowed.argv, RESUME_FLAG, run.providerSessionId],
        cwd: run.cwd,
        env: { ...run.agentEnv },
        ...(allowed.downgrade === undefined ? {} : { permissionDowngrade: allowed.downgrade })
      })
      continue
    }
    actions.push({
      runId: run.id,
      kind: 'restart',
      reason: 'no-provider-session',
      worktreeId: run.worktreeId,
      // A recorded recipe may carry `--resume` of its own; without a session to resume it can only
      // fail, so the restart drops every copy.
      argv: withoutResumeArgv(allowed.argv)?.argv ?? allowed.argv,
      cwd: run.cwd,
      env: { ...run.agentEnv },
      ...(allowed.downgrade === undefined ? {} : { permissionDowngrade: allowed.downgrade })
    })
  }
  return actions
}

type AllowedArgv = { argv: string[]; downgrade?: PermissionDowngrade }

/**
 * The recorded argv, brought down to the level the project is at now. A full-access project keeps
 * its bypass flag; every other level loses it, and the removal is reported so the recovery can say
 * what it changed. A recipe with no bypass flag is never touched.
 */
function atCurrentPermissionLevel(argv: readonly string[], current: PermissionLevel): AllowedArgv {
  if (current === 'full' || !argvCarriesBypass(argv)) {
    return { argv: [...argv] }
  }
  const stripped = withoutBypassFlags(argv)
  if (stripped === null) {
    return { argv: [...argv] }
  }
  return {
    argv: stripped.argv,
    downgrade: { recorded: 'full', effective: current, removed: stripped.removed }
  }
}

type BaseArgv = { ok: true; argv: string[] } | { ok: false; reason: string }

/**
 * The argv every recovery action starts from: the recorded command line, tokenized as a command
 * (its first token is the binary), or `claude` plus the recorded args when no command was recorded.
 */
function baseArgv(run: StewardRun): BaseArgv {
  if (run.agentCommand.trim()) {
    const command = splitAgentArgs(run.agentCommand)
    if (!command.ok) {
      return { ok: false, reason: `agent-command-unparseable: ${command.error}` }
    }
    return { ok: true, argv: command.tokens }
  }
  const args = splitAgentArgs(run.agentArgs)
  if (!args.ok) {
    return { ok: false, reason: `agent-args-unparseable: ${args.error}` }
  }
  return { ok: true, argv: [FALLBACK_AGENT_COMMAND, ...args.tokens] }
}

export type SplitAgentArgs = { ok: true; tokens: string[] } | { ok: false; error: string }

/**
 * Split a recorded recipe fragment (`agentArgs`, or the whole `agentCommand`), both of which are
 * written by the launcher as shell text, into argv entries with the same tokenizer the launcher
 * uses to parse a recipe, so quoting round-trips: `--append-system-prompt "a b"` stays one entry, `''`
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
 * Every `--resume` and the value after it, removed from anywhere in argv, in both spellings the CLI
 * accepts: the separate form (`--resume sess-1`, where the flag takes one value) and the joined one
 * (`--resume=sess-1`, one token that carries its own value). Only these two are stripped: the short
 * aliases `-r`/`-c` are deliberately left alone, because a recorded recipe may use them for
 * something other than a session id and guessing wrong would break the restart.
 *
 * Recovery strips resume args both for its own restart fallback and for a recorded recipe that
 * already had some, so it scans the whole vector instead of only the tail. Null when nothing was
 * stripped.
 */
export function withoutResumeArgv(argv: readonly string[]): ResumeStrip | null {
  const stripped: string[] = []
  let removed = 0
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token.startsWith(RESUME_FLAG_EQUALS)) {
      // `--resume=sess-1` carries its own value; stripping only the flag would leave the id behind
      // as a stray argument.
      removed += 1
      continue
    }
    if (token !== RESUME_FLAG) {
      stripped.push(token)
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
