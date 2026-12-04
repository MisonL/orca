import { build } from 'esbuild'
import { join } from 'node:path'
import {
  ORCAD_SLACK_SOCKET_ENTRY,
  ORCAD_SLACK_WEB_API_ENTRY
} from '../../src/shared/orcad-artifacts.ts'
import { ORCAD_SERVER_BUILD_TARGET } from './orcad-entry-build.mjs'

// The gateway dynamic-imports both Slack SDKs. They stay external to the server bundle because
// socket-mode reaches undici, whose node:sqlite imports the bundle graph gate forbids; each SDK
// ships here as one CJS file that the runtime require resolves from node_modules.
export async function stageOrcadSlackSdk(root, outputDir) {
  for (const [specifier, entry] of [
    ['@slack/socket-mode', ORCAD_SLACK_SOCKET_ENTRY],
    ['@slack/web-api', ORCAD_SLACK_WEB_API_ENTRY]
  ]) {
    await build({
      stdin: {
        contents: `module.exports = require('${specifier}')`,
        resolveDir: root,
        sourcefile: 'orcad-slack-sdk-entry.js'
      },
      bundle: true,
      platform: 'node',
      target: ORCAD_SERVER_BUILD_TARGET,
      format: 'cjs',
      outfile: join(outputDir, entry),
      minify: true,
      sourcemap: false,
      logLevel: 'error'
    })
  }
}
