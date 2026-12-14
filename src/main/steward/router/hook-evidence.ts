import type { LedgerStore } from '../ledger/store'
import type { StewardRun } from '../ledger/types'
import { parseShellCommandWords } from './quoting'

/**
 * The bypass check (design §2.3): the tool-call fan-out reads what a `Bash` call **ran**, and a run
 * whose worker ran something other than `orca steward verify -- <cmd>` loses its evidence — one
 * `evidence-bypass` event, and the router downgrades the run to `not-verified`.
 *
 * Judged on the after half of the call (both its success and its failure), never the before half:
 * a call the permission layer denies fires `PreToolUse` and no Post event at all — measured on the
 * macOS test machine, 2026-12-14, with a probe hook on all three Bash events; the log of a denied
 * `bash -c 'echo denied-probe'` held exactly one line, `PreToolUse`. The acceptance criterion speaks
 * of *executed* commands, and a denied line executed nothing, so a recorder on the before half turned
 * a worker's natural `--help` probe into a poisoned run (12-13: a bare `suggest --help` ran and a
 * `ledger list` was denied; both were recorded, and the denial alone would have been enough).
 *
 * The judgement is made on the shell's own segmentation, never on the raw text: the line is split
 * into commands at its unquoted operators and each command into words with quotes honoured, so a
 * `printf 'orca steward verify'` argument contains the words but runs nothing, and a quoted `|` or `;`
 * is part of a command's argument rather than a boundary.
 */

/** The executables the spec accepts before `steward`: the CLI under any of its names. */
const ORCA_EXECUTABLES: ReadonlySet<string> = new Set(['orca', 'orca-dev', 'orca-ide'])

/** One accepted tool call as the fan-out sends it; everything but `Bash` is ignored. */
export type ToolCallPayload = {
  tool_name?: string
  tool_input?: { command?: string }
}

/** Why a call was not a verify: the words are there but no real call, or its quoting does not parse. */
export type BypassReason = 'no-verify' | 'unparseable'

/**
 * Whether one word starts an Orca CLI: a bare executable name, or a path whose last segment is one
 * (`/usr/local/bin/orca`, `./node_modules/.bin/orca-dev`).
 */
function isOrcaExecutable(word: string): boolean {
  const name = (word.split(/[/\\]/).at(-1) ?? '').replace(/\.exe$/i, '')
  return ORCA_EXECUTABLES.has(name)
}

/**
 * True when some command on the line runs `steward verify`, with the word before `steward` being
 * an Orca executable name. Adjacency is required: `steward verify` taken as a command of its own,
 * or as an argument to something else, is not the evidence command.
 */
function commandsCallVerify(commands: string[][]): boolean {
  return commands.some((words) =>
    words.some(
      (word, index) =>
        word === 'steward' &&
        words[index + 1] === 'verify' &&
        index > 0 &&
        isOrcaExecutable(words[index - 1])
    )
  )
}

/**
 * How a Bash call failed to go through verify, or null when it did. Anything but a `Bash` call with
 * a command string is not judged here (null): only a command line can bypass the command evidence.
 */
export function bypassReason(payload: ToolCallPayload): BypassReason | null {
  if (payload.tool_name !== 'Bash' || typeof payload.tool_input?.command !== 'string') {
    return null
  }
  const commands = parseShellCommandWords(payload.tool_input.command)
  // An unclosed quote leaves the real argv unknown, so verify cannot be proven to have run.
  if (commands === null) {
    return 'unparseable'
  }
  return commandsCallVerify(commands) ? null : 'no-verify'
}

/** True when the Bash call did not go through `orca steward verify`; false for anything else. */
export function bypassed(payload: ToolCallPayload): boolean {
  return bypassReason(payload) !== null
}

/** What `recordToolCallBypass` did: recorded for this run, or nothing to record. */
export type ToolCallRecord =
  | { recorded: false }
  | { recorded: true; runId: string; reason: BypassReason }

/**
 * Attribute one executed tool call to the run behind a pane: the pane names a pty, the pty names the
 * in-flight run, and a bypass is written as that run's `evidence-bypass` event (design §2.3).
 *
 * Production call site: `notifyToolCallExecuted` in `tool-call-wiring.ts` runs on the after half of
 * every Claude tool call; there it passes `store: getLedger()` and `resolvePtyId: getPtyIdForPaneKey`
 * (from `src/main/ipc/pty/pane/key-state`) with the payload's pane key. Nothing else is needed: a
 * pane no run holds answers `{ recorded: false }` and writes nothing.
 */
export function recordToolCallBypass(args: {
  /** The ledger to write in; production passes the booted singleton. */
  store: Pick<LedgerStore, 'findRunByPtyId' | 'appendEvent'>
  /** The pane the tool call came from (`ORCA_PANE_KEY` of the hook's environment). */
  paneKey: string
  resolvePtyId: (paneKey: string) => string | null | undefined
  payload: ToolCallPayload
  now?: number
}): ToolCallRecord {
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
