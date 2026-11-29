// What the acceptance needs from inside a running Orca, over its DevTools endpoint.
// Usage: node drive.mjs <port> <action> [arg]
// The app is started with --remote-debugging-port on 127.0.0.1 (the test machine itself); the runner
// stops the app right after each of these calls, so nothing remote-debuggable outlives them.
import { readFileSync } from 'node:fs'
import WebSocket from './ws/index.js'

const [port, action, arg] = process.argv.slice(2)
const PROJECT_ID = `project:repo:acceptance::${process.env.HOME}/accept/projects/acceptance`
const q = (value) => JSON.stringify(value)
const EXPRESSIONS = {
  'steward-projects': `return await window.api.steward.listProjects()`,
  'steward-runs': `return await window.api.steward.listRuns({ onlyOpen: true })`,
  'steward-events': `return await window.api.steward.listProjectEvents({ projectId: ${q(arg)} })`,
  addrepo: `return await window.api.repos.add({ path: ${q(arg)}, kind: 'folder' })`,
  'repo-list': `return await window.api.repos.list()`,
  // PROJECT_ID and TEXT are interpolated here, before the expression is sent: Runtime.evaluate runs
  // in the renderer, where `process` and module scope do not exist.
  'submit-message': `return await (async () => {
    const projects = await window.api.steward.listProjects()
    const sent = await window.api.steward.submitMessage({ projectId: ${q(PROJECT_ID)}, text: ${q(arg)} })
    return { projects, sent }
  })()`,
  'floating-cwd': `return window.api.settings.all().settings.floatingTerminalCwd`,
  reload: `location.reload(); return 'reloading'`,
  'upgrade:set-settings': `return await (async () => {
    const before = await window.api.settings.get()
    const added = await window.api.settings.set({ floatingTerminalTrustedCwds: [...(before.floatingTerminalTrustedCwds ?? []), ${q(arg)}] })
    const afterTrust = await window.api.settings.get()
    const cwd = await window.api.settings.set({ floatingTerminalCwd: ${q(arg)} })
    const after = await window.api.settings.get()
    return { before: before.floatingTerminalCwd, added, trust: afterTrust.floatingTerminalTrustedCwds, cwd, final: after.floatingTerminalCwd, finalTrust: after.floatingTerminalTrustedCwds, sameObject: before === after }
  })()`,
  now: `return Date.now()`
}
const body = action === 'expr' ? readFileSync(arg, 'utf8') : EXPRESSIONS[action]
if (body === undefined) {
  console.error('unknown action', action, Object.keys(EXPRESSIONS).join(' '))
  process.exit(2)
}
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const page = targets.find((t) => t.type === 'page' && String(t.url).includes('index.html'))
if (!page) {
  console.log(
    JSON.stringify({
      error: 'no-target',
      targets: targets.map((t) => ({ type: t.type, url: t.url }))
    })
  )
  process.exit(2)
}
const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false })
await new Promise((resolve, reject) => {
  ws.once('open', resolve)
  ws.once('error', reject)
})
ws.send(
  JSON.stringify({
    id: 1,
    method: 'Runtime.evaluate',
    params: { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true }
  })
)
const reply = await new Promise((resolve) => {
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data))
    if (parsed.id === 1) {
      resolve(parsed)
    }
  })
})
ws.close()
const value = reply.result?.exceptionDetails
  ? {
      exception:
        reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails.text
    }
  : reply.result?.result?.value
console.log(JSON.stringify(value === undefined ? null : value))
