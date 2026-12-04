import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { runProcessSync } from '@orca/process-host'
import {
  ORCAD_ARTIFACTS,
  ORCAD_SERVER_ENTRY_FILENAME,
  ORCAD_SLACK_SOCKET_ENTRY,
  ORCAD_SLACK_WEB_API_ENTRY
} from '../../src/shared/orcad-artifacts.ts'
import { stageOrcadSlackSdk } from './orcad-slack-sdk-package.mjs'

const root = join(import.meta.dirname, '..', '..')
// Outside the repo, so Node cannot fall back to the checkout's node_modules.
const deployment = realpathSync(mkdtempSync(join(tmpdir(), 'orcad-slack-sdk-')))

beforeAll(async () => {
  await stageOrcadSlackSdk(root, deployment)
}, 60_000)

afterAll(() => {
  rmSync(deployment, { recursive: true, force: true })
})

it("resolves the gateway's lazy Slack requires from the deployed server under plain Node", () => {
  const filenames = ORCAD_ARTIFACTS.map((artifact) => artifact.filename)
  expect(filenames).toContain(ORCAD_SLACK_SOCKET_ENTRY)
  expect(filenames).toContain(ORCAD_SLACK_WEB_API_ENTRY)
  const server = join(deployment, ORCAD_SERVER_ENTRY_FILENAME)
  writeFileSync(
    server,
    `const load = require('node:module').createRequire(__filename);
    const socket = load('@slack/socket-mode');
    const web = load('@slack/web-api');
    console.log(JSON.stringify({
      socketResolved: load.resolve('@slack/socket-mode'),
      webResolved: load.resolve('@slack/web-api'),
      socketClient: typeof socket.SocketModeClient,
      webClient: typeof web.WebClient
    }));`
  )
  const loaded = runProcessSync({
    program: process.execPath,
    args: [server],
    cwd: deployment,
    env: { ORCA_BACKGROUND_LAUNCH: '1' },
    timeoutMs: 30_000
  })
  expect(loaded.code, loaded.stderr.slice(-2_000)).toBe(0)
  expect(JSON.parse(loaded.stdout.trim())).toEqual({
    socketResolved: join(deployment, ORCAD_SLACK_SOCKET_ENTRY),
    webResolved: join(deployment, ORCAD_SLACK_WEB_API_ENTRY),
    socketClient: 'function',
    webClient: 'function'
  })
}, 40_000)
