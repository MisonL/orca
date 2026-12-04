// ast-grep matches as Oxlint-shaped diagnostics for the changed-code gate. Split out of
// `check-changed-code-quality.mjs`, whose own budget is tight, and chunked for argv limits.
import { chunkPaths } from './argv-chunks.mjs'
import { scanAstGrep } from './ast-grep-scan.mjs'

/** ast-grep matches as Oxlint-shaped diagnostics; `info` flaky-test rules are owned by their ratchet. */
export function runAstGrepScan(root, files) {
  return chunkPaths(files).flatMap((chunk) =>
    scanAstGrep(root, { minSeverity: 'warning', paths: chunk }).map((match) => ({
      filename: match.file,
      code: `ast-grep(${match.ruleId})`,
      message: match.message,
      labels: [
        {
          span: {
            line: match.range.start.line + 1,
            offset: match.range.byteOffset.start,
            length: match.range.byteOffset.end - match.range.byteOffset.start
          }
        }
      ]
    }))
  )
}
