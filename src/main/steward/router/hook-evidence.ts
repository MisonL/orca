import {
  resolveStartupShell,
  tokenizeStartupCommand
} from '../../../shared/agent-launch/startup/tui-agent-startup-shell'
import type { LedgerStore } from '../ledger/store'
import type { StewardRun } from '../ledger/types'

/**
 * The bypass check (design §2.3): the `PreToolUse` hook reads what a `Bash` call is about to run, and
 * a run whose worker ran something other than `orca steward verify -- <cmd>` loses its evidence — one
 * `evidence-bypass` event, and the router downgrades the run to `not-verified`.
 *
 * The judgement is made on parsed tokens, never on the raw text: a `printf 'orca steward verify'`
 * argument contains the words but runs nothing, so only a real adjacent `steward verify` pair counts.
 */

/** The executables the spec accepts before `steward`: the CLI under any of its names. */
const ORCA_EXECUTABLES: ReadonlySet<string> = new Set(['orca', 'orca-dev', 'orca-ide'])

/** The `PreToolUse` payload as the hook harness sends it; everything but `Bash` is ignored. */
export type PreToolUsePayload = {
  tool_name?: string
  tool_input?: { command?: string }
}

/** Why a call was not a verify: its words are there but no `steward verify` pair, or its quoting does not parse. */
export type BypassReason = 'no-verify' | 'unparseable'

/** End-of-command and redirection characters: whatever follows one starts a word the shell reads anew. */
const OPERATOR_CHARACTERS = ';&|<>()'

/**
 * Whether one word starts an Orca CLI: a bare executable name, or a path whose last segment is one
 * (`/usr/local/bin/orca`, `./node_modules/.bin/orca-dev`).
 */
function isOrcaExecutable(word: string): boolean {
  const name = (word.split(/[/\\]/).at(-1) ?? '').replace(/\.exe$/i, '')
  return ORCA_EXECUTABLES.has(name)
}

/**
 * The tokens cut into shell commands at their operators. The tokenizer groups on whitespace and
 * quotes but keeps operators inside words (`orca steward verify -- x;`, `orca; steward verify`), so
 * each token is also split wherever an operator character appears; a quoted operator is not one,
 * which is why the split happens after tokenizing and never on the raw text.
 */
function commandSegments(tokens: readonly string[]): string[][] {
  // Split at operators: a word after one starts a new command (`orca steward verify -- x; pnpm test`).
  const segments: string[][] = [[]]
  for (const token of tokens) {
    for (const word of token.split(new RegExp(`[${OPERATOR_CHARACTERS}]`))) {
      if (word === '') {
        segments.push([])
      } else {
        segments.at(-1)?.push(word)
      }
    }
  }
  return segments.filter((segment) => segment.length > 0)
}

/**
 * True when some command on the line runs `steward verify`, with the token before `steward` being
 * an Orca executable name. Adjacency is required: `steward verify` taken as a command of its own,
 * or as an argument to something else, is not the evidence command.
 */
function tokensCallVerify(tokens: readonly string[]): boolean {
  return commandSegments(tokens).some((segment) =>
    segment.some(
      (word, index) =>
        word === 'steward' &&
        segment[index + 1] === 'verify' &&
        index > 0 &&
        isOrcaExecutable(segment[index - 1])
    )
  )
}

/**
 * How a Bash call failed to go through verify, or null when it did. Anything but a `Bash` call with
 * a command string is not judged here (null): only a command line can bypass the command evidence.
 */
export function bypassReason(payload: PreToolUsePayload): BypassReason | null {
  if (payload.tool_name !== 'Bash' || typeof payload.tool_input?.command !== 'string') {
    return null
  }
  const tokens = tokenizeStartupCommand(
    payload.tool_input.command,
    resolveStartupShell(process.platform)
  )
  // An unclosed quote leaves the real argv unknown, so verify cannot be proven to have run.
  return tokens.ok && tokensCallVerify(tokens.tokens)
    ? null
    : tokens.ok
      ? 'no-verify'
      : 'unparseable'
}

/** True when the Bash call did not go through `orca steward verify`; false for anything else. */
export function bypassed(payload: PreToolUsePayload): boolean {
  return bypassReason(payload) !== null
}

/** What `recordPreToolUse` did: recorded for this run, or nothing to record. */
export type PreToolUseRecord =
  | { recorded: false }
  | { recorded: true; runId: string; reason: BypassReason }

/**
 * Attribute one `PreToolUse` payload to the run behind a pane: the pane names a pty, the pty names
 * the in-flight run, and a bypass is written as that run's `evidence-bypass` event (design §2.3).
 *
 * Production call site (Task 10 wires it): the agent-hook handling in `src/main/agent-hooks/` runs on
 * every `PreToolUse`; there it passes `store: getLedger()` and `resolvePtyId: getPtyIdForPaneKey`
 * (from `src/main/ipc/pty/pane/key-state`) with the payload's pane key. Nothing else is needed: a
 * pane no run holds answers `{ recorded: false }` and writes nothing.
 */
export function recordPreToolUse(args: {
  /** The ledger to write in; production passes the booted singleton. */
  store: Pick<LedgerStore, 'findRunByPtyId' | 'appendEvent'>
  /** The pane the tool call came from (`ORCA_PANE_KEY` of the hook's environment). */
  paneKey: string
  resolvePtyId: (paneKey: string) => string | null | undefined
  payload: PreToolUsePayload
  now?: number
}): PreToolUseRecord {
  const reason = bypassReason(args.payload)
  if (reason === null) {
    return { recorded: false }
  }
  const ptyId = args.resolvePtyId(args.paneKey)
  const run: StewardRun | null = ptyId ? args.store.findRunByPtyId(ptyId) : null
  if (run === null) {
    return { recorded: false }
  }
  args.store.appendEvent({
    runId: run.id,
    kind: 'evidence-bypass',
    payload: JSON.stringify({ command: args.payload.tool_input?.command ?? '', reason }),
    at: args.now ?? Date.now()
  })
  return { recorded: true, runId: run.id, reason }
}
