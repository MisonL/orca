import { build } from 'esbuild'
import { join } from 'node:path'
import { ORCAD_LINEAR_SDK_ENTRY } from '../../src/shared/orcad-artifacts.ts'
import { ORCAD_SERVER_BUILD_TARGET } from './orcad-entry-build.mjs'

// Bundle @linear/sdk into one CJS file for lazy require: copying would expose chunk names that change each release.
// The metafile feeds the shipped-graph gate in build-orcad.mjs.
export async function stageOrcadLinearSdk(root, outputDir) {
  const result = await build({
    stdin: {
      contents: "module.exports = require('@linear/sdk')",
      resolveDir: root,
      sourcefile: 'orcad-linear-sdk-entry.js'
    },
    bundle: true,
    platform: 'node',
    target: ORCAD_SERVER_BUILD_TARGET,
    format: 'cjs',
    outfile: join(outputDir, ORCAD_LINEAR_SDK_ENTRY),
    minify: true,
    sourcemap: false,
    metafile: true,
    logLevel: 'error'
  })
  return [result.metafile]
}
