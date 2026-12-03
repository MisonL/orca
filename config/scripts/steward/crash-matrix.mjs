#!/usr/bin/env node
/**
 * Steward M1 crash matrix (Task 8).
 *
 * Proves that crashing the desktop app with `kill -9` at a random moment cannot corrupt the steward
 * ledger: after a restart every unfinished run is either recovered or handed to a person, no run is
 * silently dropped, and a run left mid-recovery by the crash is not recovered twice.
 *
 * Every round runs against its own throwaway profile:
 *
 *   seed 3 open runs (ledger write API) -> start a dev instance -> kill -9 at 5/15/30s
 *     -> restart -> kill -9 again while a run is `recovering` -> restart -> assert
 *
 * Safety (this script runs inside the user's production Orca):
 *   - Nothing is ever killed by name, cwd or command pattern. The only pids this script will signal
 *     are the `runnerPid` recorded in `out/dev-instance.json` and its `ps -o pid,ppid` descendants.
 *   - Every target pid is proven to belong to this round before it is signalled: `ps eww -p <pid>`
 *     must show `ORCA_DEV_USER_DATA_PATH=<this round's profile>` (or `ORCA_USER_DATA_PATH=`). One
 *     pid without that evidence aborts the whole run with nothing killed.
 *   - The script refuses to signal itself or any of its own ancestors, so the production Orca that
 *     hosts this terminal can never be a target even if the process tree were misread.
 *
 * Usage:
 *   node config/scripts/steward/crash-matrix.mjs --dry-run
 *   node config/scripts/steward/crash-matrix.mjs --rounds 3
 *   node config/scripts/steward/crash-matrix.mjs --rounds 5
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import {
  CRASH_DELAYS_MS,
  IN_FLIGHT_STATES,
  LEDGER_FILE_NAME,
  PROFILE_SOCKET_BUDGET,
  RECOVERING_WINDOW_TIMEOUT_MS,
  RUNS_PER_ROUND,
  UNIX_SOCKET_PATH_LIMIT,
  WORK_ROOT_PARENT,
  WORK_ROOT_PREFIX,
  assert,
  cliLedgerList,
  cliLedgerPathLine,
  cliLedgerShow,
  isPidRunning,
  killVerifiedTree,
  log,
  logStep,
  nowIso,
  prepareCliSnapshot,
  prepareSeedBundle,
  printTree,
  protectedPids,
  resolveVerifiedTree,
  seedLedger,
  shutdownVerifiedTree,
  sleep
} from './crash-matrix-runtime.mjs'
import {
  clearActiveInstance,
  countRecoveredProcesses,
  getActiveInstance,
  isSettled,
  probeCdpOnce,
  recoveryAccounting,
  seededRunStates,
  startDevInstance,
  waitForAppReady,
  waitForSettled
} from './crash-matrix-instance.mjs'

// ---------------------------------------------------------------------------------------------
// one round
// ---------------------------------------------------------------------------------------------

async function runRound({ round, workRoot, cliEntry, seedBundle }) {
  const roundLabel = `r${round}`
  const roundDir = path.join(workRoot, roundLabel)
  const profileDir = path.join(roundDir, 'profile')
  mkdirSync(profileDir, { recursive: true })
  const delayMs = CRASH_DELAYS_MS[(round - 1) % CRASH_DELAYS_MS.length]
  const markerBase = 600_000 + round * 100
  const result = {
    round,
    status: 'failed',
    profileDir,
    delayMs,
    recoveryRekill: 'not-attempted',
    notes: [],
    crashes: [],
    assertions: {},
    ledgerSnapshots: []
  }

  logStep(round, `profile ${profileDir}`)
  logStep(round, `crash delay ${delayMs}ms, measured from the \`pnpm dev\` spawn`)

  // 1. seed the ledger through its write API.
  const created = seedLedger({
    bundlePath: seedBundle,
    profileDir,
    roundLabel,
    count: RUNS_PER_ROUND,
    markerBase
  })
  const seeds = created.map((entry, index) => ({
    id: entry.id,
    index,
    roundLabel,
    seconds: entry.seconds,
    pidMarker: entry.pidMarker
  }))
  logStep(round, `seeded ${seeds.length} runs: ${seeds.map((s) => s.id).join(', ')}`)

  // 2. the ledger location the CLI resolves must be this round's file, not production's.
  const ledgerLine = cliLedgerPathLine({ cliEntry, profileDir })
  const expectedLedgerPath = path.join(profileDir, LEDGER_FILE_NAME)
  assert(
    ledgerLine !== null && path.resolve(ledgerLine) === path.resolve(expectedLedgerPath),
    `the CLI resolved the ledger at ${ledgerLine ?? '<none>'}, expected ${expectedLedgerPath}`
  )
  logStep(round, `CLI ledger: ${ledgerLine}`)

  const seededStates = seededRunStates({ cliEntry, profileDir, seeds })
  const missingAfterSeed = seededStates.filter((entry) => entry.run === null)
  assert(
    missingAfterSeed.length === 0,
    `seed runs missing from the ledger: ${missingAfterSeed.map((e) => e.seed.id)}`
  )
  result.assertions.seededStates = seededStates.map((entry) => ({
    id: entry.seed.id,
    state: entry.run.state,
    ptyId: entry.run.ptyId
  }))

  // 3. first launch, crashed at a fixed offset from the spawn — never after waiting for boot, or the
  //    delay would stop meaning what the brief asks for.
  let instance = await startDevInstance({
    profileDir,
    logFile: path.join(roundDir, 'launch-1.log'),
    round,
    label: 'launch 1'
  })

  // 4. random moment crash.
  const crashAt = instance.spawnStartedAt + delayMs
  const remaining = crashAt - Date.now()
  logStep(
    round,
    `waiting for spawn+${delayMs}ms before the first kill (${Math.max(0, remaining)}ms left)`
  )
  if (remaining > 0) {
    await sleep(remaining)
  }
  const answeredCdpBeforeCrash = await probeCdpOnce(instance.record)
  logStep(
    round,
    `crashing at spawn+${Date.now() - instance.spawnStartedAt}ms; the app answered on CDP before the crash: ${answeredCdpBeforeCrash}`
  )
  const inFlightBeforeCrash = seededRunStates({ cliEntry, profileDir, seeds }).filter(
    (entry) => entry.run !== null && IN_FLIGHT_STATES.has(entry.run.state)
  )
  logStep(round, `in flight at the first crash: ${inFlightBeforeCrash.length}/${seeds.length}`)
  result.assertions.appAnsweredCdpBeforeFirstCrash = answeredCdpBeforeCrash
  result.assertions.crashOffsetMs = Date.now() - instance.spawnStartedAt
  result.assertions.inFlightBeforeFirstCrash = inFlightBeforeCrash.map((entry) => ({
    id: entry.seed.id,
    state: entry.run.state
  }))
  assert(
    inFlightBeforeCrash.length > 0,
    'no seeded run was in flight at the crash moment; this round would assert nothing'
  )
  const crash1 = killVerifiedTree({
    label: `crash 1 (kill -9 after ${delayMs}ms)`,
    runnerPid: instance.record.runnerPid,
    profileDir,
    record: instance.record
  })
  result.crashes.push({
    phase: 'first',
    at: nowIso(),
    delayMs,
    runnerPid: instance.record.runnerPid,
    signalled: crash1.signalled,
    alreadyGone: crash1.alreadyGone,
    inFlight: result.assertions.inFlightBeforeFirstCrash
  })
  await sleep(3_000)
  const survivors1 = crash1.signalled.filter((entry) => isPidRunning(entry.pid))
  assert(
    survivors1.length === 0,
    `pids survived kill -9: ${survivors1.map((e) => e.pid).join(', ')}`
  )
  logStep(round, `kill -9 done: ${crash1.signalled.length} pid(s), none survived`)

  // 5. restart and watch for a run in the `recovering` window.
  instance = await startDevInstance({
    profileDir,
    logFile: path.join(roundDir, 'launch-2.log'),
    round,
    label: 'launch 2'
  })
  const recoveringObservation = await watchForRecovering({ cliEntry, profileDir, seeds, round })

  if (recoveringObservation.observed) {
    logStep(
      round,
      `run ${recoveringObservation.runId} entered \`recovering\` ${Date.now() - instance.announcedAt}ms after the restart announcement; killing again`
    )
    result.recoveryRekill = 'observed-and-killed'
    result.assertions.recoveringObserved = {
      runId: recoveringObservation.runId,
      state: recoveringObservation.state,
      at: nowIso()
    }
    const crash2 = killVerifiedTree({
      label: 'crash 2 (kill -9 while a run was recovering)',
      runnerPid: instance.record.runnerPid,
      profileDir,
      record: instance.record
    })
    result.crashes.push({
      phase: 'during-recovery',
      at: nowIso(),
      runnerPid: instance.record.runnerPid,
      signalled: crash2.signalled,
      alreadyGone: crash2.alreadyGone,
      recoveringRunId: recoveringObservation.runId
    })
    await sleep(3_000)
    const survivors2 = crash2.signalled.filter((entry) => isPidRunning(entry.pid))
    assert(
      survivors2.length === 0,
      `pids survived the second kill -9: ${survivors2.map((e) => e.pid).join(', ')}`
    )
    logStep(round, `second kill -9 done: ${crash2.signalled.length} pid(s), none survived`)

    instance = await startDevInstance({
      profileDir,
      logFile: path.join(roundDir, 'launch-3.log'),
      round,
      label: 'launch 3'
    })
    result.finalLaunch = 'launch-3'
  } else {
    const settled = seededRunStates({ cliEntry, profileDir, seeds }).every((entry) =>
      isSettled(entry)
    )
    result.recoveryRekill = 'skipped'
    result.notes.push(
      settled
        ? `no run was observed in \`recovering\` within ${RECOVERING_WINDOW_TIMEOUT_MS}ms even though every run settled; the recovery window was shorter than one CLI poll (~320ms). This round proves restart recovery and ledger durability only.`
        : `no run was observed in \`recovering\` within ${RECOVERING_WINDOW_TIMEOUT_MS}ms and the runs never settled; the dev app may not have booted.`
    )
    logStep(round, `SKIPPED the second kill: ${result.notes.at(-1)}`)
    result.finalLaunch = 'launch-2'
  }

  // 6. final assertions on the state the last restart produced.
  logStep(round, 'waiting for every seeded run to settle after the final restart')
  const finalStates = await waitForSettled({ cliEntry, profileDir, seeds, round, label: 'settle' })

  const dropped = finalStates.filter((entry) => entry.run === null)
  assert(dropped.length === 0, `runs disappeared from the ledger: ${dropped.map((e) => e.seed.id)}`)
  const unfinished = finalStates.filter((entry) => IN_FLIGHT_STATES.has(entry.run.state))
  assert(
    unfinished.length === 0,
    `runs left unfinished after recovery: ${JSON.stringify(unfinished.map((e) => ({ id: e.seed.id, state: e.run.state })))}`
  )
  const openList = cliLedgerList({ cliEntry, profileDir, open: true })
  const stillOpen = openList.filter((run) => seeds.some((seed) => seed.id === run.id))
  assert(
    stillOpen.length === 0,
    `--open still lists seeded runs: ${stillOpen.map((run) => run.id)}`
  )

  const accounting = []
  for (const entry of finalStates) {
    const shown = cliLedgerShow({ cliEntry, profileDir, runId: entry.seed.id })
    const accountingEntry = recoveryAccounting(shown.events)
    accounting.push({
      id: entry.seed.id,
      state: entry.run.state,
      ptyId: entry.run.ptyId,
      claims: accountingEntry.claims.length,
      resolutions: accountingEntry.resolutions.size,
      abandonedClaims: accountingEntry.abandonedClaims.map((claim) => claim.attemptId),
      latestClaimResolved: accountingEntry.latestClaimResolved,
      duplicatedResolutions: accountingEntry.duplicatedResolutions.map(([attemptId, count]) => ({
        attemptId,
        count
      })),
      returnedToLaunching: shown.events.filter(
        (event) =>
          event.kind === 'recovery' && JSON.parse(event.payload ?? '{}').state === 'launching'
      ).length,
      eventKinds: shown.events.map((event) => event.kind)
    })
  }
  const parked = accounting.filter((entry) => entry.latestClaimResolved === false)
  assert(
    parked.length === 0,
    `runs are parked on a recovery claim nothing will finish: ${JSON.stringify(parked)}`
  )
  const doubled = accounting.filter((entry) => entry.duplicatedResolutions.length > 0)
  assert(doubled.length === 0, `a recovery attempt resolved twice: ${JSON.stringify(doubled)}`)

  const liveProcesses = countRecoveredProcesses(seeds)
  assert(
    liveProcesses.length <= seeds.length,
    `more recovered processes are alive than runs were seeded: ${JSON.stringify(liveProcesses)}`
  )

  result.assertions.finalStates = finalStates.map((entry) => ({
    id: entry.seed.id,
    state: entry.run.state,
    ptyId: entry.run.ptyId,
    settled: isSettled(entry)
  }))
  result.assertions.openListEmpty = true
  result.assertions.recoveryAccounting = accounting
  result.assertions.liveRecoveredProcesses = liveProcesses

  // 7. leave the profile for evidence, but stop the instance.
  const shutdown = await shutdownVerifiedTree({
    label: 'round teardown',
    runnerPid: instance.record.runnerPid,
    profileDir,
    record: instance.record
  })
  clearActiveInstance()
  result.assertions.teardown = shutdown

  result.status = result.recoveryRekill === 'observed-and-killed' ? 'green' : 'skipped'
  return result
}

async function watchForRecovering({ cliEntry, profileDir, seeds, round }) {
  const deadline = Date.now() + RECOVERING_WINDOW_TIMEOUT_MS
  let polls = 0
  while (Date.now() < deadline) {
    let runs
    try {
      runs = cliLedgerList({ cliEntry, profileDir })
    } catch {
      // The app may be rewriting the ledger at the exact moment we read a copy; keep polling, but
      // only for a bounded time — a genuinely unreadable ledger is caught by the assertions.
      polls += 1
      await sleep(200)
      continue
    }
    polls += 1
    const hit = runs.find(
      (run) => seeds.some((seed) => seed.id === run.id) && run.state === 'recovering'
    )
    if (hit) {
      return { observed: true, runId: hit.id, state: hit.state, polls }
    }
    // Every run terminal or recovered means this boot's recovery has finished: no `recovering` window
    // is still coming, so stop watching instead of burning the whole timeout.
    const byId = new Map(runs.map((run) => [run.id, run]))
    const allSettled = seeds.every((seed) => isSettled({ seed, run: byId.get(seed.id) ?? null }))
    if (allSettled) {
      logStep(
        round,
        `every seeded run settled after ${polls} CLI polls; no \`recovering\` window was observed`
      )
      return { observed: false, runId: null, state: null, polls, settledFirst: true }
    }
    await sleep(120)
  }
  logStep(
    round,
    `watched for \`recovering\` for ${RECOVERING_WINDOW_TIMEOUT_MS}ms over ${polls} CLI polls`
  )
  return { observed: false, runId: null, state: null, polls }
}

// ---------------------------------------------------------------------------------------------
// dry run
// ---------------------------------------------------------------------------------------------

async function dryRun({ workRoot, cliEntry, seedBundle }) {
  const round = 0
  const roundDir = path.join(workRoot, 'dry-run')
  const profileDir = path.join(roundDir, 'profile')
  mkdirSync(profileDir, { recursive: true })

  log('')
  log('=== dry run: full round plan, no SIGKILL will be sent ===')
  log(`profile:      ${profileDir}`)
  log(`CLI entry:    ${cliEntry}`)
  log(
    `crash delays: ${CRASH_DELAYS_MS.map((ms) => `${ms}ms`).join(' / ')} rotated per round, measured from the \`pnpm dev\` spawn`
  )
  log(
    'per round:    seed 3 open runs -> pnpm dev -> crash -> restart -> crash during recovery -> restart -> assert'
  )
  log('')

  const created = seedLedger({
    bundlePath: seedBundle,
    profileDir,
    roundLabel: 'dry',
    count: RUNS_PER_ROUND,
    markerBase: 700_000
  })
  const seeds = created.map((entry, index) => ({
    id: entry.id,
    index,
    roundLabel: 'dry',
    seconds: entry.seconds,
    pidMarker: entry.pidMarker
  }))
  const ledgerLine = cliLedgerPathLine({ cliEntry, profileDir })
  log(`CLI ledger:   ${ledgerLine}`)
  assert(
    ledgerLine !== null &&
      path.resolve(ledgerLine) === path.resolve(path.join(profileDir, LEDGER_FILE_NAME)),
    `the CLI resolved the ledger at ${ledgerLine ?? '<none>'}`
  )

  const instance = await startDevInstance({
    profileDir,
    logFile: path.join(roundDir, 'dry-launch.log'),
    round,
    label: 'dry run launch'
  })
  await waitForAppReady({ record: instance.record, round, label: 'dry run launch' })

  const { verified } = resolveVerifiedTree({
    runnerPid: instance.record.runnerPid,
    profileDir,
    record: instance.record
  })
  log('')
  log(`=== would signal with SIGKILL: ${verified.length} pid(s) (leaves first) ===`)
  printTree(verified)
  log('')
  log(`evidence for every pid above: ps eww contains ORCA_DEV_USER_DATA_PATH=${profileDir}`)
  const sample = verified[0]
  log(`sample: ps eww -p ${sample.pid}`)
  log(`  ${sample.environmentLine.slice(0, 400).replace(/\n/g, ' ')}`)
  log('')
  log(
    `runs seeded and now open in the app: ${seededRunStates({ cliEntry, profileDir, seeds })
      .map((entry) => `${entry.seed.id}=${entry.run?.state ?? 'missing'}`)
      .join(', ')}`
  )

  // Shut down for real, but only through the runner's own SIGTERM path: the dry run proves the target
  // set is exactly the dev instance (a graceful exit takes the whole set down) without ever issuing
  // the SIGKILL the real round uses.
  const shutdown = await shutdownVerifiedTree({
    label: 'dry run teardown (SIGTERM only)',
    runnerPid: instance.record.runnerPid,
    profileDir,
    record: instance.record
  })
  const left = verified.filter((entry) => isPidRunning(entry.pid))
  log(
    `teardown: SIGTERM to runnerPid ${instance.record.runnerPid}, escalated=${JSON.stringify(shutdown.escalated)}`
  )
  log(
    `pids still alive after teardown: ${left.length === 0 ? 'none' : left.map((entry) => entry.pid).join(', ')}`
  )
  log('')
  log('dry run finished: no SIGKILL was issued.')
  return {
    status: left.length === 0 ? 'green' : 'failed',
    profileDir,
    leftovers: left.map((entry) => entry.pid)
  }
}

// ---------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { rounds: 3, dryRun: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--rounds') {
      const value = Number(argv[++index])
      assert(Number.isInteger(value) && value > 0, '--rounds needs a positive integer')
      options.rounds = value
    } else if (arg.startsWith('--rounds=')) {
      const value = Number(arg.slice('--rounds='.length))
      assert(Number.isInteger(value) && value > 0, '--rounds needs a positive integer')
      options.rounds = value
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: node config/scripts/steward/crash-matrix.mjs [--rounds N] [--dry-run]')
    return 0
  }

  const workRoot = path.join(
    WORK_ROOT_PARENT,
    `${WORK_ROOT_PREFIX}${randomBytes(3).toString('hex')}`
  )
  mkdirSync(workRoot, { recursive: true })
  const longestProfile = path.join(workRoot, `r${options.rounds}`, 'profile')
  assert(
    path.join(longestProfile, 'x'.repeat(PROFILE_SOCKET_BUDGET)).length <= UNIX_SOCKET_PATH_LIMIT,
    `the round profile path ${longestProfile} is too long for a Unix socket under macOS (${UNIX_SOCKET_PATH_LIMIT} bytes); the app's daemon would fail to listen`
  )
  log(`work root: ${workRoot}`)
  log(
    `this script: pid ${process.pid}, parent ${process.ppid}, TERM_PROGRAM=${process.env.TERM_PROGRAM ?? 'none'}`
  )
  log(`protected pids (this script and its ancestors): ${[...protectedPids()].join(', ')}`)

  const cliEntry = prepareCliSnapshot({ workRoot })
  const seedBundle = prepareSeedBundle({ workRoot })

  if (options.dryRun) {
    const summary = await dryRun({ workRoot, cliEntry, seedBundle })
    writeFileSync(
      path.join(workRoot, 'summary.json'),
      `${JSON.stringify({ dryRun: summary }, null, 2)}\n`
    )
    log(`summary: ${path.join(workRoot, 'summary.json')}`)
    return summary.status === 'green' ? 0 : 1
  }

  const rounds = []
  for (let round = 1; round <= options.rounds; round += 1) {
    try {
      const result = await runRound({ round, workRoot, cliEntry, seedBundle })
      rounds.push(result)
      logStep(round, `RESULT: ${result.status.toUpperCase()}`)
    } catch (error) {
      rounds.push({ round, status: 'failed', error: error.message, stack: error.stack })
      logStep(round, `RESULT: FAILED — ${error.message}`)
      // An aborted round can leave its dev instance running. Shut it down, but only through the same
      // verified tree: if the identity check cannot be made, nothing is signalled.
      const active = getActiveInstance()
      if (active.instance !== null && active.profileDir !== null) {
        try {
          const teardown = await shutdownVerifiedTree({
            label: 'aborted round teardown',
            runnerPid: active.instance.record.runnerPid,
            profileDir: active.profileDir,
            record: active.instance.record
          })
          logStep(round, `aborted round teardown: escalated=${JSON.stringify(teardown.escalated)}`)
        } catch (teardownError) {
          logStep(round, `aborted round teardown refused: ${teardownError.message}`)
        }
      }
      // Stop at the first failure: every later round would run against a machine whose state we no
      // longer understand.
      break
    }
  }

  const summaryPath = path.join(workRoot, 'summary.json')
  writeFileSync(summaryPath, `${JSON.stringify({ workRoot, rounds }, null, 2)}\n`)
  log('')
  log('=== crash matrix summary ===')
  for (const round of rounds) {
    log(
      `round ${round.round}: ${round.status.toUpperCase()}${round.error ? ` — ${round.error}` : ''}${round.recoveryRekill ? ` (recovery re-kill: ${round.recoveryRekill})` : ''}`
    )
  }
  log(`summary: ${summaryPath}`)
  log(`profiles kept for evidence under ${workRoot}`)
  return rounds.every((round) => round.status === 'green') ? 0 : 1
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    console.error(error?.stack ?? error)
    process.exitCode = 1
  }
)
