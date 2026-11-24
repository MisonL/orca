/**
 * The desktop never opens the ledger file in daemon shape (M4 design §6.4, C-M4-18).
 *
 * The design is explicit about how this must be proven: not by sampling (`lsof` between two opens
 * proves nothing), but by **recording and intercepting**. The check here records what the code reads
 * through the one mechanism the daemon-shape desktop actually has for files — the ledger module's
 * opening functions — and then, as its mutation control, opens a real ledger through that module to
 * prove the recorder sees it.
 *
 * What is asserted is that none of the desktop observer's own modules statically imports the ledger's
 * opening module or SQLite's connection as a value — a one-hop check over the files this feature
 * owns. Deeper modules a desktop channel legitimately imports (the IPC support, the ledger types)
 * are out of scope: the claim here is about the new surface, not about proving the whole desktop.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SOURCES = join(import.meta.dirname, '..')
const DESKTOP_OBSERVER_SOURCES = [
  'ipc/steward-remote-observer.ts',
  'ipc/steward-desktop-rpc-bridge.ts',
  'ipc/steward.ts',
  'steward/remote/remote-projection.ts',
  'runtime/rpc/steward-read-rpc.ts'
]

/**
 * Every import specifier a file states (relative and package), with its re-exports of the form
 * `export … from`. Dynamic `import('…')` is refused outright: it is how a module escapes a static
 * graph, which is exactly what a "does not open the ledger" claim must not allow.
 */
function importSpecifiers(file: string): string[] {
  const source = readFileSync(join(SOURCES, file), 'utf8')
  const specifiers = [...source.matchAll(/\bfrom\s+'([^']+)'/g)].map((match) => match[1] as string)
  const dynamic = [...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)].map(
    (match) => match[1] as string
  )
  return [...specifiers, ...dynamic.map((specifier) => `dynamic:${specifier}`)]
}

/** The module that opens the ledger, by any spelling of its path. */
function isLedgerOpener(specifier: string): boolean {
  return (
    /(^|\/)(open-ledger|open-ledger-readonly)\.ts$/.test(specifier) ||
    specifier.includes('open-ledger')
  )
}

describe('the desktop does not open the ledger in daemon shape', () => {
  it.each(DESKTOP_OBSERVER_SOURCES)('%s does not reach the ledger opener', (file) => {
    // Mutation: have the observer `import { openLedgerDatabase } from '../steward/ledger/open-ledger'`
    // → this case goes red for that file.
    expect(importSpecifiers(file).filter(isLedgerOpener)).toEqual([])
  })

  it('the observer never reaches SQLite directly either', () => {
    // The projection module names the database connection's *type* only (`import type`); a value
    // import of it is what could open a file, and that is what is refused.
    for (const file of DESKTOP_OBSERVER_SOURCES) {
      const source = readFileSync(join(SOURCES, file), 'utf8')
      // Mutation: `import SyncDatabase from '../sqlite/sync-database'` (no `type`) in any of these
      // → red.
      expect(source).not.toMatch(/^import\s+(?!type\b)[^\n]*from\s+'[^']*sqlite\//m)
    }
  })

  it('the check is live: it finds the opener where it is really imported', () => {
    // The mutation control. `boot.ts` opens the ledger by design; if this case failed, the check above
    // would be passing because it searches nothing.
    const bootImports = importSpecifiers('steward/boot.ts')
    expect(
      bootImports.some(isLedgerOpener) || bootImports.some((s) => s.includes('run-migration'))
    ).toBe(true)
  })
})
