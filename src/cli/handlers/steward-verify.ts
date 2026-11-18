import { constants as osConstants } from 'node:os'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { runProcess } from '@orca/process-host'
import type { HandlerContext } from '../dispatch'
import { STEWARD_RUN_ENV } from '../../main/steward/ledger/record-launch'
import { appendCommandEvidence } from '../../main/steward/ledger/command-evidence'
import { openLedgerDatabase } from '../../main/steward/ledger/open-ledger'
import { ledgerStoreOn } from '../../main/steward/ledger/store'
import type { StewardRunSummary } from '../../main/steward/ledger/types'
import { acceptsVerifyCommands } from '../../main/steward/router/evidence'
import { stewardLedgerPath } from './steward'

/**
 * `orca steward verify -- <cmd…>` is the one CLI subcommand that writes the ledger (design §2.3):
 * the worker runs every acceptance command through it, it runs the real command unchanged, and it
 * records what actually happened — the command line and its real exit code — as this run's
 * `command` event. Startup is the desktop's; this command never contacts a runtime.
 *
 * Usage: `orca steward verify [--run <runId>] -- <command…>`. The run is `--run` or
 * `ORCA_STEWARD_RUN` (what every dispatched worker terminal carries). It must be in flight, already
 * started, and the current directory must be exactly the run's cwd; otherwise the command exits 2
 * and writes nothing — 1 is never a refusal, it is what the command itself returned. A command that
 * cannot be started is recorded as exit code 1. Everything after `--` is the command verbatim,
 * flags included, and none of it is parsed as orca's: `main` dispatches this subcommand before the
 * generic flag parser, and it has no spec entry. `--json` *before* `--` (where orca's own flags
 * live) is refused: the command's output is its own, and there is no JSON of verify's to produce.
 */

/**
 * A refusal exits 2 — the code for a command that was not run at all — so a worker can tell "you may
 * not run this here" apart from "the command failed", which is its own real exit code (1 included).
 */
const REFUSED_EXIT_CODE = 2

/** What a spawn error stands for: the exit code a shell reports for a command it cannot execute. */
const SPAWN_FAILED_EXIT_CODE = 1

/**
 * The command to run: `rawArgs` is everything after `steward verify` (the CLI hands handlers their
 * arguments past the command path), and the command follows the `--` separator. Flags before it
 * (`--run`) belong to verify; everything after it belongs to the command, its own flags included.
 */
export function verifyCommandArgs(rawArgs: readonly string[]): string[] {
  const separator = rawArgs.indexOf('--')
  if (separator === -1) {
    return []
  }
  const command = rawArgs.slice(separator + 1)
  // Postcondition, not paranoia: the evidence is the command line recorded here, so a first
  // argument that is itself a flag would have been recorded as the program, which is not one.
  return command.length > 0 && command[0].startsWith('--') ? [] : command
}

/** The recorded form of a command: what a person would type, which is what the report must quote. */
function commandLine(args: readonly string[]): string {
  return args
    .map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`))
    .join(' ')
}

/** The run this command is for, read back from the ledger; null when it may not be attributed. */
function verifyRun(ledgerPath: string, runId: string, cwd: string): StewardRunSummary | null {
  // Read without migrating: the one entry point allowed to upgrade the file is the owner's at the
  // drain point (§6.3). A verify that migrated here would do it under whatever other verify is still
  // running — the very stranding C-M4-19 exists to prevent. The run columns are v1..v8, so this read
  // is legal on both shapes.
  const db = openLedgerDatabase(ledgerPath, { allowMigrate: false })
  const store = ledgerStoreOn(db)
  try {
    const run = store.getRun(runId)
    return run !== null && acceptsVerifyCommands(run) && sameDirectory(run.cwd, cwd) ? run : null
  } finally {
    store.close()
  }
}

/**
 * Whether the two paths name the same directory. Compared resolved and canonicalized: `/tmp` and
 * `/private/tmp` are one directory, and a worker that `cd`s through a symlink is still in its run's.
 */
function sameDirectory(left: string, right: string): boolean {
  try {
    return realpathSync(resolve(left)) === realpathSync(resolve(right))
  } catch {
    return resolve(left) === resolve(right)
  }
}

/** Record one command on the run, at the moment it finished. */
function recordCommand(
  ledgerPath: string,
  runId: string,
  args: string[],
  exitCode: number
): EvidenceReport {
  const result = appendCommandEvidence(
    ledgerPath,
    runId,
    JSON.stringify({ command: commandLine(args), exitCode })
  )
  return result.written
    ? { written: true, runCost: result.runCost }
    : { written: false, detail: result.reason }
}

/** What the worker is told about its evidence, and whether its run's cost can count from it. */
type EvidenceReport =
  | { written: true; runCost: 'counted' | 'not-counted' }
  | { written: false; detail?: string }

/**
 * Run `argv` as a real child with the caller's standard streams, so output and exit code are the
 * command's own. Resolves with its exit code; a child that cannot be started counts as exit 1, the
 * code a shell reports, and is still recorded — the evidence says what was attempted.
 *
 * The spawn is the host's own runner (no timeout: the command runs as long as it needs). With
 * `stdio: 'inherit'` nothing is captured, so the runner is asked for no output budget at all.
 */
async function runCommand(argv: readonly string[], cwd: string): Promise<number> {
  try {
    const result = await runProcess({
      program: argv[0],
      args: argv.slice(1),
      cwd,
      stdio: 'inherit',
      timeoutMs: null,
      maxOutputBytes: 0
    })
    return exitCodeOf(result.code, result.signal)
  } catch {
    return SPAWN_FAILED_EXIT_CODE
  }
}

/** The exit code a finished child stands for: its own, or 128 + the signal that killed it. */
function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) {
    return code
  }
  return signal === null ? SPAWN_FAILED_EXIT_CODE : 128 + (osConstants.signals[signal] ?? 0)
}

/**
 * Refuse: say what was wrong on stderr and exit 2. Not a thrown error, because the CLI reports every
 * thrown error as exit 1, which here would read as the command having run and failed.
 */
function refuse(message: string): void {
  console.error(`${message} Usage: orca steward verify [--run <runId>] -- <command…>`)
  process.exitCode = REFUSED_EXIT_CODE
}

/**
 * The handler itself. Refuses before running anything — and so writes nothing — unless: a run id is
 * given (`ORCA_STEWARD_RUN`, or `--run` when the environment names none), the ledger that holds it
 * exists, the run is in flight and actually started, and the current directory is exactly the run's
 * cwd. Every refusal exits 2.
 *
 * The trust boundary: the run id decides whose evidence this is, and its only proof is the
 * environment the dispatch wrote into the worker's terminal. `--run` is for recomputing by hand
 * outside one; inside a dispatched terminal it may agree with the environment or be refused, never
 * override it — a sibling run of the same worktree would pass every other check.
 */
export async function runVerifyCommand(ctx: HandlerContext): Promise<void> {
  if (ctx.json) {
    return refuse('verify runs a command and records it; it has no --json output.')
  }
  const command = verifyCommandArgs(ctx.rawArgs ?? [])
  if (command.length === 0) {
    return refuse('No command was given after `--`.')
  }
  const runFlag = ctx.flags.get('run')
  if (runFlag !== undefined && (typeof runFlag !== 'string' || runFlag === '')) {
    return refuse('--run needs a run id.')
  }
  const envRunId = process.env[STEWARD_RUN_ENV] ?? ''
  // `--run` may only *supply* the run. Inside a dispatched terminal the environment already names
  // it, and a flag naming a different one — a sibling run in the same worktree, which would pass the
  // in-flight and cwd checks — would write this command's evidence into that run.
  if (runFlag !== undefined && envRunId !== '' && runFlag !== envRunId) {
    return refuse(
      `--run ${JSON.stringify(runFlag)} conflicts with ${STEWARD_RUN_ENV}=${JSON.stringify(envRunId)}; a command is recorded on the run it was dispatched for.`
    )
  }
  const runId = runFlag ?? envRunId
  if (runId === '') {
    return refuse(
      `Not inside a dispatched steward run: neither --run nor ${STEWARD_RUN_ENV} names one.`
    )
  }
  const ledgerPath = stewardLedgerPath()
  // A verify outside any dispatched run must not mint an empty ledger just to say so.
  if (!existsSync(ledgerPath)) {
    return refuse(`No steward ledger at ${ledgerPath}.`)
  }
  if (verifyRun(ledgerPath, runId, process.cwd()) === null) {
    return refuse(
      `Run ${runId} is unknown, not in flight, or its working directory is not ${process.cwd()}.`
    )
  }
  const exitCode = await runCommand(command, process.cwd())
  reportEvidence(recordCommand(ledgerPath, runId, command, exitCode))
  process.exitCode = exitCode
}

/**
 * Say whether the evidence landed, **beside** the command's exit code rather than through it (design
 * §6.3 C-M4-19.3). The exit code is the command's own and cannot be borrowed: `exitCodeOf` passes the
 * child's code through verbatim, so any number this command might pick is one the child could have
 * returned. The machine-readable line is therefore the only channel a worker may read, and it is
 * emitted on every path so its absence — not its value — is what would signal a broken verify.
 */
function reportEvidence(result: EvidenceReport): void {
  if (result.written) {
    process.stdout.write('evidence: written\n')
    // A v8 file takes the evidence but has no cost table to count it through (Task 5 / Task 9).
    // Said on stderr, not as a second stdout line: the worker's cost check reads this channel only.
    if (result.runCost === 'not-counted') {
      process.stderr.write(
        'steward verify: the ledger predates run costs; this command cannot be counted against the run\n'
      )
    }
    return
  }
  process.stderr.write(`steward verify: evidence not recorded (${result.detail ?? 'unknown'})\n`)
  process.stdout.write('evidence: missing\n')
}
