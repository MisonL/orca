// Start a stand-in steward worker through the app's daemon, over the daemon's own wire protocol,
// so the worker is a daemon-owned session from the first byte — the thing the upgrade has to leave
// alone.
//
// The wire is the one `DaemonPtyAdapter` speaks: hello {type, version, token, clientId, role}, then
// NDJSON requests {id, type, payload} with replies {id, ...}. `createOrAttach` with a command makes
// the daemon fork the PTY; every byte the worker prints comes back on this socket, so the script
// waits for the worker's own log line before it says the session exists.
//
// A UI dispatch would reach the same daemon call through the app's spawn path; this removes that
// path (its pane claim and `ORCA_STEWARD_RUN` takeover) from the loop, and `seed-run.mjs` writes the
// run row the dispatch would have written instead.
//
// Usage: node launch-worker.mjs <profile> <runId> <projectDir> <log> <outDir>
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import net from 'node:net'

// The daemon pairs a control socket with a stream socket of the same client before it will start a
// terminal (`authenticatedPairEstablished` + `streamSocket`). Both say hello with the same clientId
// and token; the control socket carries the request, the stream socket carries the PTY's bytes.
function connect(socketPath, hello) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(hello)}\n`)
      resolve(socket)
    })
    socket.once('error', reject)
  })
}

const [profile, runId, projectDir, log, outDir] = process.argv.slice(2)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Boot's liveness probe asks the daemon and needs a working control/stream pair: wait for the
// daemon to publish its token before the first hello.
import { existsSync as exists } from 'node:fs'
for (let i = 0; i < 120 && !exists(join(profile, 'daemon', 'daemon-v55.token')); i += 1) {
  await sleep(500)
}
const socketPath = join(profile, 'daemon', 'daemon-v55.sock')
const token = readFileSync(join(profile, 'daemon', 'daemon-v55.token'), 'utf8').trim()
const pidRecord = JSON.parse(readFileSync(join(profile, 'daemon', 'daemon-v55.pid'), 'utf8'))

const clientId = randomUUID()
const baseHello = { type: 'hello', version: 55, token, clientId }
const client = await connect(socketPath, { ...baseHello, role: 'control' })
const stream = await connect(socketPath, {
  ...baseHello,
  role: 'stream',
  streamFraming: { mode: 'ndjson', encoding: 'base64' }
})
let buffer = ''
const waiters = new Map()
let helloResolve
const hello = new Promise((resolve) => (helloResolve = resolve))
client.on('data', (chunk) => {
  buffer += String(chunk)
  let newline
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (!line.trim()) {
      continue
    }
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (message.type === 'hello' && message.id === undefined && message.daemonIdentity) {
      helloResolve(message)
      continue
    }
    const waiter = message.id !== undefined ? waiters.get(message.id) : undefined
    if (waiter) {
      waiters.delete(message.id)
      waiter(message)
    }
  }
})
stream.on('data', () => {})
stream.on('error', () => {})
// A daemon refuses to start a terminal for a client whose control socket has gone. Keep this one
// up so the session outlives the script: what the owner believes about the session matters more
// than a tidy exit.
client.on('error', () => {})
process.on('SIGTERM', () => {})

const request = (type, payload, timeoutMs = 30000) =>
  new Promise((resolve) => {
    const id = randomUUID()
    waiters.set(id, resolve)
    client.write(`${JSON.stringify({ id, type, payload })}\n`)
    setTimeout(() => {
      if (waiters.delete(id)) {
        resolve({ error: `timeout waiting for ${type}` })
      }
    }, timeoutMs)
  })

// The daemon answers hello with `type: 'hello'` shaped `{ ok, daemonIdentity }`; the greeting it
// sends before that has no identity field, so identity is what tells an accepted hello from the
// greeting.
let helloReply = await Promise.race([
  hello,
  new Promise((r) => setTimeout(() => r({ error: 'hello timeout' }), 5000))
])
for (let i = 0; helloReply?.ok !== true && i < 20; i += 1) {
  await sleep(500)
  client.write(
    `${JSON.stringify({ type: 'hello', version: 55, token: readFileSync(join(profile, 'daemon', 'daemon-v55.token'), 'utf8').trim(), clientId, role: 'control' })}\n`
  )
  helloReply = await Promise.race([
    hello,
    new Promise((r) => setTimeout(() => r({ error: 'hello timeout' }), 5000))
  ])
}
if (helloReply?.ok !== true) {
  console.log(JSON.stringify({ helloReply }))
  process.exit(1)
}

let workerLine = null
client.on('data', (chunk) => {
  const match = String(chunk).match(/pid=(\d+) ppid=(\d+)[^\n]*run=([^\s]+)/)
  if (match && match[3] === runId) {
    workerLine = match[0]
  }
})

const sessionId = `acceptance-${runId}`
const attach = request('createOrAttach', {
  sessionId,
  cols: 120,
  rows: 32,
  cwd: projectDir,
  env: {
    PATH: `${projectDir}/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: process.env.HOME,
    LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    ORCA_STEWARD_RUN: runId,
    ORCA_STEWARD_TASK: `acceptance-task-${runId}`
  },
  // The absolute path of the acceptance's own stand-in, which is exactly what a dispatched run that
  // resolved `claude` on the launching process's PATH would start. A bare `claude` is not one: the
  // daemon's inherited PATH has no claude, and the shell would type it as a command not found.
  command: `${projectDir}/bin/claude --permission-mode acceptEdits`,
  launchAgent: 'claude'
})
const replied = await attach
const waitStart = Date.now()
while (!workerLine && Date.now() - waitStart < 15000) {
  await new Promise((r) => setTimeout(r, 250))
}
const logged = existsSync(log)
  ? readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .toReversed()
      .find((l) => l.includes(`run=${runId}`))
  : null
const workerPid = Number((logged ?? workerLine ?? '').match(/pid=(\d+)/)?.[1])
if (!Number.isFinite(workerPid)) {
  console.log(
    JSON.stringify(
      { hello: helloReply, print: replied, error: 'the daemon did not start the worker' },
      null,
      2
    )
  )
  process.exit(1)
}
let ps = null
for (let i = 0; i < 10; i += 1) {
  try {
    ps = execFileSync('/bin/ps', ['-o', 'pid=,ppid=,lstart=,command=', '-p', String(workerPid)], {
      encoding: 'utf8'
    }).trim()
    break
  } catch {
    await new Promise((r) => setTimeout(r, 200))
  }
}
writeFileSync(join(outDir, 'worker-pid'), String(workerPid))
writeFileSync(join(outDir, 'worker-start'), ps?.match(/^\s*\d+\s+\d+\s+(.+?)\s{2,}\S/)?.[1] ?? '')
console.log(
  JSON.stringify(
    { hello: helloReply, print: replied, workerPid, daemonPid: pidRecord.pid, ps, logged },
    null,
    2
  )
)
// Leave the session behind and stay: the control connection is held open, the daemon owns the PTY.
setInterval(() => {}, 1 << 30)
