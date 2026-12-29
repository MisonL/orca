import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CLI_MAIN_ENTRY_NAMES } from '../build-plugins/plain-node-entry-guard'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CLI_DIR = join(REPO_ROOT, 'src/cli')
const MAIN_DIR = join(REPO_ROOT, 'src/main')
const MAIN_RELATIVE = /^(?:\.\.\/)+main\/(.+)$/

function sourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      found.push(...sourceFiles(full))
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      found.push(full)
    }
  }
  return found
}

// `import { type A, B }` still emits a runtime binding, while `import type { A, B }` disappears at
// transpile time — only the former needs its target file to exist on disk next to the built CLI.
function isTypeOnly(clause: string): boolean {
  const trimmed = clause.trim()
  if (trimmed.startsWith('type ') || trimmed === '') {
    return trimmed !== ''
  }
  if (!trimmed.startsWith('{')) {
    return false
  }
  const braces = trimmed.slice(trimmed.indexOf('{'), trimmed.lastIndexOf('}') + 1)
  const specifiers = braces
    .slice(1, -1)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  return specifiers.length > 0 && specifiers.every((part) => part.startsWith('type '))
}

function mainPathImports(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const hits: string[] = []
  const statement = /^import\s+([\s\S]*?)\s+from\s+'([^']+)'/gm
  for (const match of source.matchAll(statement)) {
    const relative = MAIN_RELATIVE.exec(match[2] ?? '')
    if (relative === null) {
      continue
    }
    if (isTypeOnly(match[1] ?? '')) {
      continue
    }
    hits.push(relative[1] ?? '')
  }
  // A dynamic `import('…')` is a runtime edge too, and handlers under `src/cli` reach profile-state
  // and agent-hook modules this way — the specifier carries the `.js` electron-vite will emit.
  for (const match of source.matchAll(/\bimport\(\s*'([^']+)'\s*\)/g)) {
    const relative = MAIN_RELATIVE.exec(match[1] ?? '')
    if (relative !== null) {
      hits.push((relative[1] ?? '').replace(/\.js$/, ''))
    }
  }
  return hits.filter((target) => target !== '')
}

const registered = new Set<string>(CLI_MAIN_ENTRY_NAMES)
const collected = sourceFiles(CLI_DIR)

describe('the CLI build entry registration covers every main module the CLI loads by path', () => {
  it('emits an entry for each value import from src/cli into src/main', () => {
    const required = new Set<string>()
    for (const file of collected) {
      for (const target of mainPathImports(file)) {
        required.add(target)
      }
    }
    const unregistered = [...required].filter((target) => !registered.has(target)).sort()
    // A missing entry means electron-vite never writes that file into out/main, so the built CLI
    // throws `Cannot find module` the moment any command in the group is loaded.
    expect(unregistered).toEqual([])
    expect(required.size).toBeGreaterThan(0)
  })

  it('keeps every registered entry pointed at a source module that still exists', () => {
    const stale = [...registered].filter((name) => !existsSync(join(MAIN_DIR, `${name}.ts`))).sort()
    expect(stale).toEqual([])
  })
})
