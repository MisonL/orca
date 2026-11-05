/**
 * Starting the throwaway dev instance for a crash-matrix round, and the ledger assertions the round
 * ends on. The instance is identified by `out/dev-instance.json` alone; nothing here signals a pid.
 */

import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import path from 'node:path'
import {
  APP_READY_TIMEOUT_MS,
  DEV_INSTANCE_RECORD_PATH,
  REPO_ROOT,
  SETTLE_TIMEOUT_MS,
  START_RECORD_TIMEOUT_MS,
  TERMINAL_STATES,
  cliLedgerList,
  isolatedEnv,
  logStep,
  psTable,
  readDevInstanceRecord,
  recordMtimeMs,
  sleep
} from './crash-matrix-runtime.mjs'

/** The last dev instance a round started, so an aborted round can still shut it down. */
let activeInstance = null
let activeProfileDir = null

export function getActiveInstance() {
  return { instance: activeInstance, profileDir: activeProfileDir }
}

/** Forget the instance once a round has shut it down, so an abort does not try again. */
export function clearActiveInstance() {
  activeInstance = null
  activeProfileDir = null
}

// ---------------------------------------------------------------------------------------------
// the dev instance
// ---------------------------------------------------------------------------------------------

/**
 * Start `pnpm dev` against one throwaway profile and wait for `out/dev-instance.json` to be rewritten
 * with this round's profile. The record is the only thing that names the pids this round may signal,
 * so it has to be fresh (mtime past this launch) and ours (userData equal to the round profile).
 */
async function startDevInstance({ profileDir, logFile, round, label }) {
  const before = { exists: existsSync(DEV_INSTANCE_RECORD_PATH), mtimeMs: recordMtimeMs() }
  const previousRecord = readDevInstanceRecord()
  logStep(
    round,
    `${label}: out/dev-instance.json before launch exists=${before.exists} mtime=${
      before.mtimeMs === null ? 'none' : new Date(before.mtimeMs).toISOString()
    } userData=${previousRecord?.userData ?? 'none'} runnerPid=${previousRecord?.runnerPid ?? 'none'}`
  )

  const fd = openSync(logFile, 'w')
  const spawnStartedAt = Date.now()
  const child = spawn('pnpm', ['dev'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', fd, fd],
    env: isolatedEnv(profileDir, {
      // Keep the window off screen: the user is working in the production app.
      ORCA_BACKGROUND_LAUNCH: '1',
      // The pairing web bundle has nothing to do with the ledger and would only add build noise.
      ORCA_SKIP_DEV_WEB_PREPARE: '1'
    })
  })
  closeSync(fd)
  let exited = null
  child.on('exit', (code, signal) => {
    exited = { code, signal, at: Date.now() }
  })

  const deadline = spawnStartedAt + START_RECORD_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (exited !== null) {
      throw new Error(
        `${label}: pnpm dev exited (code ${exited.code}, signal ${exited.signal}) before announcing an instance; see ${logFile}`
      )
    }
    const record = readDevInstanceRecord()
    const mtimeMs = recordMtimeMs()
    if (record !== null && mtimeMs !== null && mtimeMs >= spawnStartedAt - 1_000) {
      if (path.resolve(record.userData) !== path.resolve(profileDir)) {
        throw new Error(
          `${label}: out/dev-instance.json was rewritten but points at ${record.userData}, not this round's ${profileDir}. Another dev instance is running: nothing was killed.`
        )
      }
      logStep(
        round,
        `${label}: instance announced runnerPid=${record.runnerPid} cdp=${record.cdpPort} renderer=${record.rendererPort} after ${Date.now() - spawnStartedAt}ms`
      )
      activeInstance = { record, logFile }
      activeProfileDir = profileDir
      return { record, spawnStartedAt, announcedAt: Date.now(), logFile, child }
    }
    await sleep(200)
  }
  throw new Error(
    `${label}: out/dev-instance.json was not refreshed within ${START_RECORD_TIMEOUT_MS}ms (${logFile})`
  )
}

/** One non-fatal check of the CDP endpoint: records whether the app had come up before a crash. */
async function probeCdpOnce(record) {
  if (!record?.cdpUrl) {
    return false
  }
  try {
    const response = await fetch(`${record.cdpUrl}/json/version`, {
      signal: AbortSignal.timeout(2_000)
    })
    return response.ok
  } catch {
    return false
  }
}

async function waitForAppReady({ record, round, label }) {
  const startedAt = Date.now()
  const url = record?.cdpUrl ? `${record.cdpUrl}/json/version` : null
  if (url === null) {
    logStep(round, `${label}: no cdpUrl recorded; skipping the readiness probe`)
    return
  }
  const deadline = Date.now() + APP_READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) })
      if (response.ok) {
        logStep(
          round,
          `${label}: app answered on CDP ${record.cdpUrl} after ${Date.now() - startedAt}ms`
        )
        return
      }
    } catch {}
    await sleep(500)
  }
  throw new Error(`${label}: the dev app never answered on ${url} within ${APP_READY_TIMEOUT_MS}ms`)
}

// ---------------------------------------------------------------------------------------------
// assertions
// ---------------------------------------------------------------------------------------------

function seededRunStates({ cliEntry, profileDir, seeds }) {
  const runs = cliLedgerList({ cliEntry, profileDir })
  const byId = new Map(runs.map((run) => [run.id, run]))
  return seeds.map((seed) => ({ seed, run: byId.get(seed.id) ?? null }))
}

function isSettled({ seed, run }) {
  if (run === null) {
    return false
  }
  if (TERMINAL_STATES.has(run.state)) {
    return true
  }
  // `running` is both the pre-crash state and a recovered one; only a rewritten session proves the
  // ledger acted on this boot rather than never having been read.
  return run.state === 'running' && run.ptyId !== `seed-pty-${seed.roundLabel}-${seed.index}`
}

function recoveryAccounting(events) {
  const claims = []
  const resolutions = new Map()
  for (const event of events) {
    let payload
    try {
      payload = JSON.parse(event.payload ?? '{}')
    } catch {
      payload = {}
    }
    if (event.kind === 'recovery' && payload.reason === 'recovery-claimed' && payload.attemptId) {
      claims.push({ attemptId: payload.attemptId, at: event.at })
    }
    if (event.kind === 'recovery' && payload.reason === 'recovered' && payload.attemptId) {
      resolutions.set(payload.attemptId, (resolutions.get(payload.attemptId) ?? 0) + 1)
    }
    if (event.kind === 'failed' && payload.attemptId) {
      resolutions.set(payload.attemptId, (resolutions.get(payload.attemptId) ?? 0) + 1)
    }
  }
  const openClaims = claims.filter((claim) => !resolutions.has(claim.attemptId))
  const duplicatedResolutions = [...resolutions.entries()].filter(([, count]) => count > 1)
  // A claim abandoned by a killed process is expected crash debris: boot returns that run to
  // `launching` and claims it again. What must never happen is a run whose *latest* claim is still
  // open at rest — nothing would ever finish it, and the run would be stuck in `recovering` forever.
  const latestClaim = claims.at(-1) ?? null
  const latestClaimResolved = latestClaim === null || resolutions.has(latestClaim.attemptId)
  return {
    claims,
    resolutions,
    openClaims,
    abandonedClaims: openClaims,
    latestClaimResolved,
    duplicatedResolutions
  }
}

/** Live processes whose command line is exactly one of this round's recovery recipes. */
function countRecoveredProcesses(seeds) {
  const targets = new Set(seeds.map((seed) => seed.pidMarker))
  return psTable()
    .filter((row) => targets.has(row.command.trim()))
    .map((row) => ({ pid: row.pid, command: row.command.trim() }))
}

async function waitForSettled({ cliEntry, profileDir, seeds, round, label }) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS
  let last = null
  while (Date.now() < deadline) {
    last = seededRunStates({ cliEntry, profileDir, seeds })
    if (last.every((entry) => isSettled(entry))) {
      logStep(
        round,
        `${label}: every seeded run settled after ${SETTLE_TIMEOUT_MS - (deadline - Date.now())}ms`
      )
      return last
    }
    await sleep(500)
  }
  const summary =
    last === null
      ? 'none'
      : JSON.stringify(last.map((e) => ({ id: e.seed.id, state: e.run?.state ?? 'missing' })))
  throw new Error(`${label}: runs did not settle within ${SETTLE_TIMEOUT_MS}ms: ${summary}`)
}

export {
  countRecoveredProcesses,
  isSettled,
  probeCdpOnce,
  recoveryAccounting,
  seededRunStates,
  startDevInstance,
  waitForAppReady,
  waitForSettled
}
