/**
 * The design constraint from M4 §5.3 7H: outbound IM messages may only start from the two entries a
 * person triggered — a committed human answer, or a schedule coming due — plus the runtime that
 * owns the adapters. If a worker, the drafter, or any other path learns to call the write-back, this
 * test reddens before the code does.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const STEWARD_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const NAMES = ['writeBackImTarget', 'writeBackDecisionAnswer', 'writeBackScheduleNotice']

const ALLOWED = new Set(['triggers/im/im-writeback.ts', 'triggers/im/im-runtime.ts'])

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      return sourceFiles(path)
    }
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : []
  })
}

describe('IM write-back call sites', () => {
  it('names a write-back entry only in the two-entry wiring and the IM runtime', () => {
    const callers = sourceFiles(STEWARD_ROOT)
      .filter((path) => NAMES.some((name) => readFileSync(path, 'utf8').includes(name)))
      .map((path) => relative(STEWARD_ROOT, path).split('\\').join('/'))
      .sort()
    expect(callers).toEqual([...ALLOWED].sort())
  })
})
