/**
 * Shared machinery for the steward crash matrix: profile isolation, read-only process inspection,
 * the verified-tree kill, the Task 7 CLI wrapper, and ledger seeding.
 *
 * Split out of crash-matrix.mjs only because the repository caps a source file at 600 lines; the
 * safety rules live here, so this is the file to read before changing anything about what may be
 * signalled.
 */

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { evidenceVerdict } from './crash-matrix-evidence.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const DEV_INSTANCE_RECORD_PATH = path.join(REPO_ROOT, 'out', 'dev-instance.json')
/**
 * Build output has to stay inside the checkout: the tsc-emitted CLI requires bare modules (`zod`)
 * that resolve through the repo's `node_modules`. `out/` is gitignored and `pnpm dev` only replaces
 * `out/main|preload|renderer`, so a snapshot under `out/steward-crash-matrix` survives every launch.
 */
const SCRATCH_ROOT = path.join(REPO_ROOT, 'out', 'steward-crash-matrix')

/**
 * Round profiles live in `/tmp`, not in `os.tmpdir()`, and keep a short name on purpose: macOS caps a
 * Unix socket path at 104 bytes, and the app really does bind sockets inside its userData directory
 * (`o-<pid>-<rand>.sock`, `daemon/daemon-v55.sock`). `/var/folders/.../T/orca-dev-crash-<stamp>/r1/profile`
 * is already ~100 bytes, the listen then fails with EINVAL, the daemon's session inventory becomes
 * unproven, and boot recovery declines to touch any run (observed, see docs/superpowers/notes/crash-matrix.md).
 */
const WORK_ROOT_PARENT = '/tmp'
const WORK_ROOT_PREFIX = 'orca-dev-crash-'
const UNIX_SOCKET_PATH_LIMIT = 104
/** Longest socket name the app creates inside a profile: `o-<pid>-<4 hex>.sock` plus the daemon socket. */
const PROFILE_SOCKET_BUDGET = 24

/** The crash delays, rotated per round: the brief's 5s / 15s / 30s. */
const CRASH_DELAYS_MS = [5_000, 15_000, 30_000]
/** Runs seeded per round, per the brief. */
const RUNS_PER_ROUND = 3

/** Mirrors `LEDGER_FILE_NAME` in `src/main/steward/ledger/store.ts`; cross-checked against the CLI's own `ledger:` line. */
const LEDGER_FILE_NAME = 'steward-ledger.db'

const IN_FLIGHT_STATES = new Set(['launching', 'running', 'recovering'])
const TERMINAL_STATES = new Set(['finished', 'failed', 'needs-human', 'archived'])

/**
 * How long `pnpm dev` may take to announce its profile. The first launch of a checkout compiles the
 * SSR bundle and the renderer, and on a busy host that measured 4 minutes end to end — longer than
 * the 2 minutes this used to allow, which made the matrix abort before any round existed.
 */
const START_RECORD_TIMEOUT_MS = 600_000
const APP_READY_TIMEOUT_MS = 240_000
const RECOVERING_WINDOW_TIMEOUT_MS = 180_000
const SETTLE_TIMEOUT_MS = 240_000
const CLI_TIMEOUT_MS = 60_000

/** The last dev instance this script started, so an aborted round can still shut it down. */

// ---------------------------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function log(message) {
  console.log(message)
}

function logStep(round, message) {
  console.log(`[round ${round}] ${message}`)
}

function nowIso() {
  return new Date().toISOString()
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}

function readDevInstanceRecord() {
  try {
    const parsed = JSON.parse(readFileSync(DEV_INSTANCE_RECORD_PATH, 'utf8'))
    return typeof parsed?.userData === 'string' ? parsed : null
  } catch {
    return null
  }
}

function recordMtimeMs() {
  try {
    return statSync(DEV_INSTANCE_RECORD_PATH).mtimeMs
  } catch {
    return null
  }
}

/**
 * The dev app inherits this terminal's environment, which belongs to the production Orca. Every
 * `ORCA_*` value is dropped so the throwaway instance cannot adopt a production profile, socket or
 * agent hook; only the two profile variables this round owns are put back.
 */
function isolatedEnv(profileDir, extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('ORCA_')) {
      continue
    }
    env[key] = value
  }
  env.ORCA_DEV_USER_DATA_PATH = profileDir
  // Also pinned: several main-process paths (shell-ready roots, codex homes) read this one, and an
  // inherited production value would point them at the user's real profile.
  env.ORCA_USER_DATA_PATH = profileDir
  return { ...env, ...extra }
}

// ---------------------------------------------------------------------------------------------
// process inspection (read-only; the only path to a signal)
// ---------------------------------------------------------------------------------------------

function psTable() {
  const output = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  const rows = []
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match) {
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] })
    }
  }
  return rows
}

function isPidAlive(pid) {
  try {
    execFileSync('ps', ['-p', String(pid), '-o', 'pid='], { encoding: 'utf8', stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

/**
 * A zombie is a pid the kernel still lists after the process has exited: it holds no initial
 * environment (`ps eww` shows none), and a signal to it does nothing. `ps -p` reports it as alive,
 * which is what makes a killed tree look like it "lost its profile evidence" and abort the teardown.
 *
 * Callers use this only to *remove* a pid from the set they may signal, never to add one. A pid that
 * reads as neither alive nor defunct keeps failing the evidence check exactly as before.
 */
function isPidDefunct(pid) {
  let line
  try {
    line = execFileSync('ps', ['-p', String(pid), '-o', 'stat=,command='], {
      encoding: 'utf8',
      stdio: 'pipe'
    }).trim()
  } catch {
    return false
  }
  const match = /^(\S+)\s*(.*)$/.exec(line)
  if (!match) {
    return false
  }
  return match[1].includes('Z') || match[2].includes('<defunct>')
}

/** Alive, and not a zombie: the only state in which a pid may be signalled or counted as surviving. */
function isPidRunning(pid) {
  return isPidAlive(pid) && !isPidDefunct(pid)
}

/** The full `ps eww` line for a pid: the command followed by the initial environment. */
function processEnvironmentLine(pid) {
  try {
    return execFileSync('ps', ['eww', '-p', String(pid)], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024
    })
  } catch {
    return null
  }
}

/** `runnerPid` and every `ps -o pid,ppid` descendant, leaves first is the caller's job. */
function descendantTree(rootPid) {
  const rows = psTable()
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  const children = new Map()
  for (const row of rows) {
    if (!children.has(row.ppid)) {
      children.set(row.ppid, [])
    }
    children.get(row.ppid).push(row)
  }
  const root = byPid.get(rootPid)
  if (!root) {
    return null
  }
  const entries = [{ ...root, depth: 0 }]
  const seen = new Set([rootPid])
  const walk = (pid, depth) => {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) {
        continue
      }
      seen.add(child.pid)
      entries.push({ ...child, depth })
      walk(child.pid, depth + 1)
    }
  }
  walk(rootPid, 1)
  return entries
}

/** This process and every ancestor: a signal must never reach one of them. */
function protectedPids() {
  const rows = psTable()
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  const protectedSet = new Set([process.pid, process.ppid])
  let cursor = process.ppid
  for (let hops = 0; hops < 64; hops += 1) {
    const row = byPid.get(cursor)
    if (!row || row.ppid <= 1) {
      break
    }
    protectedSet.add(row.ppid)
    cursor = row.ppid
  }
  return protectedSet
}

/**
 * Turn `runnerPid` into a list of pids this round is allowed to signal, or throw.
 *
 * The evidence rule: the process must prove it belongs to this round — either its environment names
 * this round's profile, or it is a provider supervisor whose spec names an owner that already passed
 * this check. A production Orca process carries neither, so it can never survive this check, whatever
 * the tree says; the second form exists because Orca starts POSIX providers through a supervisor that
 * is handed only the provider's environment, never its own profile variables.
 */
function resolveVerifiedTree({ runnerPid, profileDir, record }) {
  assert(
    typeof runnerPid === 'number' && Number.isInteger(runnerPid) && runnerPid > 0,
    `out/dev-instance.json has no usable runnerPid (got ${JSON.stringify(record?.runnerPid)})`
  )
  const tree = descendantTree(runnerPid)
  assert(tree !== null, `runnerPid ${runnerPid} is not running; nothing to signal`)
  const forbidden = protectedPids()
  const verified = []
  const gone = []
  const verifiedPids = new Set()
  // Parents come first, so a supervisor is judged against an owner this loop already checked.
  for (const entry of [...tree].sort((a, b) => a.depth - b.depth || a.pid - b.pid)) {
    if (forbidden.has(entry.pid)) {
      throw new Error(
        `refusing to signal ${entry.pid}: it is this script or one of its ancestors (${entry.command})`
      )
    }
    if (!isPidRunning(entry.pid)) {
      gone.push(entry)
      continue
    }
    const environmentLine = processEnvironmentLine(entry.pid)
    if (environmentLine === null) {
      gone.push(entry)
      continue
    }
    const verdict = evidenceVerdict({
      pid: entry.pid,
      environmentLine,
      profileDir,
      isVerifiedOwner: (pid) => verifiedPids.has(pid)
    })
    if (!verdict.trusted) {
      throw new Error(
        `pid ${entry.pid} (${entry.command}) has no evidence of belonging to this round's profile ${profileDir}; refusing to kill anything`
      )
    }
    verifiedPids.add(entry.pid)
    verified.push({ ...entry, environmentLine })
  }
  return { verified, gone, treeSize: tree.length }
}

function printTree(verified) {
  for (const entry of [...verified].sort((a, b) => a.depth - b.depth || a.pid - b.pid)) {
    log(`    ${'  '.repeat(entry.depth)}${entry.pid}  ${entry.command.slice(0, 120)}`)
  }
}

/**
 * `kill -9` the verified tree, leaves first so a killed parent never orphans a child we then miss.
 * Returns the pids that were signalled and the pids that were already gone.
 */
function killVerifiedTree({ label, runnerPid, profileDir, record }) {
  const { verified, gone } = resolveVerifiedTree({ runnerPid, profileDir, record })
  assert(verified.length > 0, `${label}: the verified tree is empty; refusing to proceed`)
  log(`${label}: ${verified.length} pid(s) verified against ${profileDir}`)
  printTree(verified)
  const signalled = []
  for (const entry of [...verified].sort((a, b) => b.depth - a.depth || b.pid - a.pid)) {
    try {
      process.kill(entry.pid, 'SIGKILL')
      signalled.push({ pid: entry.pid, depth: entry.depth, command: entry.command })
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        throw error
      }
    }
  }
  return { signalled, alreadyGone: gone.map((entry) => entry.pid) }
}

/**
 * Graceful teardown of a verified tree (used at the end of a round, never as the crash step): the
 * runner turns SIGTERM into a shutdown of the electron-vite group, which is the app's own exit path.
 */
async function shutdownVerifiedTree({ label, runnerPid, profileDir, record }) {
  const { verified } = resolveVerifiedTree({ runnerPid, profileDir, record })
  if (verified.length === 0) {
    return { signalled: [], escalated: [] }
  }
  log(`${label}: shutting down ${verified.length} verified pid(s) with SIGTERM`)
  try {
    process.kill(runnerPid, 'SIGTERM')
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw error
    }
  }
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (verified.every((entry) => !isPidRunning(entry.pid))) {
      return { signalled: [runnerPid], escalated: [] }
    }
    await sleep(250)
  }
  const survivors = verified.filter((entry) => isPidRunning(entry.pid))
  // A verified pid that turned into a zombie since the resolve is already gone: drop it, never signal it.
  // Re-read under the same rule the resolve used, so a supervisor stays eligible here too.
  const survivorPids = new Set(verified.map((entry) => entry.pid))
  const escalated = []
  for (const entry of [...survivors].sort((a, b) => b.depth - a.depth || b.pid - a.pid)) {
    if (isPidDefunct(entry.pid)) {
      continue
    }
    const environmentLine = processEnvironmentLine(entry.pid)
    const verdict = evidenceVerdict({
      pid: entry.pid,
      environmentLine,
      profileDir,
      isVerifiedOwner: (pid) => survivorPids.has(pid)
    })
    if (!verdict.trusted) {
      throw new Error(`survivor ${entry.pid} lost its profile evidence; refusing to escalate`)
    }
    try {
      process.kill(entry.pid, 'SIGKILL')
      escalated.push(entry.pid)
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        throw error
      }
    }
  }
  return { signalled: [runnerPid], escalated }
}

// ---------------------------------------------------------------------------------------------
// the ledger, seen only through the Task 7 CLI
// ---------------------------------------------------------------------------------------------

function runCli({ cliEntry, profileDir, args }) {
  const result = execFileSync(process.execPath, [cliEntry, ...args], {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: isolatedEnv(profileDir)
  })
  return result
}

/** One line of the human-readable listing: `ledger: <path>`. Asserted to be this round's file. */
function cliLedgerPathLine({ cliEntry, profileDir }) {
  const output = runCli({ cliEntry, profileDir, args: ['steward', 'ledger', 'list'] })
  const line = output
    .split('\n')
    .map((value) => value.trim())
    .find((value) => value.startsWith('ledger:'))
  return line === undefined ? null : line.slice('ledger:'.length).trim()
}

function cliLedgerList({ cliEntry, profileDir, open = false }) {
  const args = ['steward', 'ledger', 'list', '--json']
  if (open) {
    args.push('--open')
  }
  const output = runCli({ cliEntry, profileDir, args })
  let parsed
  try {
    parsed = JSON.parse(output)
  } catch {
    throw new Error(
      `CLI did not print JSON for \`${args.join(' ')}\`: ${String(output).slice(0, 400)}`
    )
  }
  if (parsed && parsed.ok === false) {
    throw new Error(
      `CLI reported ${parsed.error?.code ?? 'an error'}: ${parsed.error?.message ?? 'unknown'}`
    )
  }
  assert(
    Array.isArray(parsed?.runs),
    `CLI output has no runs array: ${String(output).slice(0, 400)}`
  )
  return parsed.runs
}

function cliLedgerShow({ cliEntry, profileDir, runId }) {
  const output = runCli({
    cliEntry,
    profileDir,
    args: ['steward', 'ledger', 'show', runId, '--json', '--include-payload']
  })
  const parsed = JSON.parse(output)
  assert(parsed?.run?.id === runId, `CLI did not report run ${runId}`)
  return parsed
}

// ---------------------------------------------------------------------------------------------
// seeding (the ledger write API, bundled so this script never re-implements the schema)
// ---------------------------------------------------------------------------------------------

const SEED_SOURCE = (repoRoot) => `
import { openLedger } from ${JSON.stringify(path.join(repoRoot, 'src/main/steward/ledger/store'))}

const [dbPath, profileDir, roundLabel, countRaw, markerBaseRaw] = process.argv.slice(2)
const count = Number(countRaw)
const markerBase = Number(markerBaseRaw)
const store = openLedger(dbPath)

const projectId = 'project:crash-matrix'
store.upsertProject({ id: projectId, worktreeId: '', kind: 'git', permissionLevel: 'standard' })
const existing = store.findTaskByGoal(projectId, 'crash matrix ' + roundLabel)
const task = existing ?? store.createTask({ id: 'task:crash-matrix:' + roundLabel, projectId, goal: 'crash matrix ' + roundLabel, acceptance: '' })

const created = []
for (let index = 0; index < count; index += 1) {
  // A per-run sleep duration gives the recovered terminal a command line nothing else on this host
  // can produce, so a leftover process from a double recovery is countable without pattern-killing.
  const seconds = markerBase + index
  const command = 'sleep ' + seconds
  const run = store.startRun({
    id: 'crash-' + roundLabel + '-' + index,
    taskId: task.id,
    agent: 'claude',
    providerSessionId: null,
    launchCommand: command,
    agentCommand: command,
    agentArgs: String(seconds),
    agentEnv: {},
    cwd: profileDir,
    environmentId: 'local',
    ptyId: 'seed-pty-' + roundLabel + '-' + index,
    worktreeId: ''
  })
  created.push({ id: run.run.id, created: run.created, seconds, pidMarker: 'sleep ' + seconds })
}

store.close()
console.log(JSON.stringify(created))
`

/**
 * Build the CLI the rest of this script asserts through, then snapshot it out of `out/`.
 *
 * The snapshot is not an optimization: `pnpm dev` rebuilds `out/main` with electron-vite and the
 * tsc-emitted `out/main/steward/...` modules the handler requires disappear with it. Copying the
 * freshly built tree first keeps every round's assertions on the build that existed before the first
 * launch, so a round cannot pass or fail because a dev rebuild happened in the middle of it.
 */
function prepareCliSnapshot({ workRoot }) {
  log('building the CLI used for every assertion (config/scripts/build-cli.mjs)...')
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'config', 'scripts', 'build-cli.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'inherit'
  })
  const built = path.join(REPO_ROOT, 'out')
  const handlerDependency = path.join(built, 'main', 'steward', 'ledger', 'store.js')
  assert(
    existsSync(path.join(built, 'cli', 'index.js')),
    `the CLI was not built at ${built}/cli/index.js`
  )
  assert(
    existsSync(handlerDependency),
    `the built CLI requires ${handlerDependency}; the build did not emit the ledger module`
  )
  const snapshot = path.join(SCRATCH_ROOT, `cli-${path.basename(workRoot)}`)
  mkdirSync(snapshot, { recursive: true })
  for (const name of ['cli', 'main', 'shared', 'packages']) {
    const source = path.join(built, name)
    if (existsSync(source)) {
      cpSync(source, path.join(snapshot, name), { recursive: true })
    }
  }
  cpSync(path.join(built, 'package.json'), path.join(snapshot, 'package.json'))
  const cliEntry = path.join(snapshot, 'cli', 'index.js')
  assert(existsSync(cliEntry), `the CLI snapshot has no entry point at ${cliEntry}`)
  log(`CLI snapshot at ${cliEntry}`)
  return cliEntry
}

function prepareSeedBundle({ workRoot }) {
  const seedDir = path.join(SCRATCH_ROOT, `seed-${path.basename(workRoot)}`)
  mkdirSync(seedDir, { recursive: true })
  const sourcePath = path.join(seedDir, 'seed-ledger.ts')
  const bundlePath = path.join(seedDir, 'seed-ledger.mjs')
  writeFileSync(sourcePath, SEED_SOURCE(REPO_ROOT), 'utf8')
  const require = createRequire(import.meta.url)
  const esbuild = require('esbuild')
  esbuild.buildSync({
    entryPoints: [sourcePath],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: bundlePath,
    logLevel: 'warning'
  })
  return bundlePath
}

function seedLedger({ bundlePath, profileDir, roundLabel, count, markerBase }) {
  const dbPath = path.join(profileDir, LEDGER_FILE_NAME)
  const output = execFileSync(
    process.execPath,
    [bundlePath, dbPath, profileDir, roundLabel, String(count), String(markerBase)],
    { encoding: 'utf8', env: isolatedEnv(profileDir), maxBuffer: 16 * 1024 * 1024 }
  )
  const parsed = JSON.parse(output)
  assert(
    Array.isArray(parsed) && parsed.length === count,
    `seed script created ${parsed?.length} runs`
  )
  for (const entry of parsed) {
    assert(entry.created === true, `seeding run ${entry.id} did not create a row`)
  }
  return parsed
}

export {
  assert,
  cliLedgerList,
  cliLedgerPathLine,
  cliLedgerShow,
  descendantTree,
  isPidAlive,
  isPidDefunct,
  isPidRunning,
  isolatedEnv,
  killVerifiedTree,
  log,
  logStep,
  nowIso,
  prepareCliSnapshot,
  prepareSeedBundle,
  printTree,
  processEnvironmentLine,
  protectedPids,
  psTable,
  readDevInstanceRecord,
  recordMtimeMs,
  resolveVerifiedTree,
  runCli,
  seedLedger,
  shutdownVerifiedTree,
  sleep
}

export {
  APP_READY_TIMEOUT_MS,
  CLI_TIMEOUT_MS,
  CRASH_DELAYS_MS,
  DEV_INSTANCE_RECORD_PATH,
  IN_FLIGHT_STATES,
  LEDGER_FILE_NAME,
  PROFILE_SOCKET_BUDGET,
  RECOVERING_WINDOW_TIMEOUT_MS,
  REPO_ROOT,
  RUNS_PER_ROUND,
  SCRATCH_ROOT,
  SETTLE_TIMEOUT_MS,
  START_RECORD_TIMEOUT_MS,
  TERMINAL_STATES,
  UNIX_SOCKET_PATH_LIMIT,
  WORK_ROOT_PARENT,
  WORK_ROOT_PREFIX
}
