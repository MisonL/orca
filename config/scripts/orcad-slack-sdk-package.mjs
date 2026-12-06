import { build } from 'esbuild'
import { join } from 'node:path'
import {
  ORCAD_SLACK_SOCKET_ENTRY,
  ORCAD_SLACK_WEB_API_ENTRY
} from '../../src/shared/orcad-artifacts.ts'
import { ORCAD_SERVER_BUILD_TARGET } from './orcad-entry-build.mjs'

// The gateway loads both Slack SDKs through `createRequire` (not dynamic import): the staged files
// are minified CJS without a package.json, which an ESM import would only expose as `default`.
// They stay external to the server bundle because socket-mode reaches undici, whose node:sqlite
// imports the bundle graph gate forbids; each SDK ships here as one CJS file the runtime requires
// from node_modules. The metafiles feed the shipped-graph gate in build-orcad.mjs.
export async function stageOrcadSlackSdk(root, outputDir) {
  const metafiles = []
  for (const [specifier, entry] of [
    ['@slack/socket-mode', ORCAD_SLACK_SOCKET_ENTRY],
    ['@slack/web-api', ORCAD_SLACK_WEB_API_ENTRY]
  ]) {
    const result = await build({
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
      metafile: true,
      logLevel: 'error'
    })
    metafiles.push(result.metafile)
  }
  return metafiles
}
