import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { removeTree } from '../../src/shared/windows-transient-lock-removal.ts'

const require = createRequire(import.meta.url)
const {
  assertPackagedRuntimePeerClosure,
  createPackagedRuntimeNodeModuleResources
} = require('../packaged-runtime-node-modules.cjs')

function resourcePaths(electronPlatformName) {
  return new Set(
    createPackagedRuntimeNodeModuleResources(electronPlatformName).map((resource) =>
      resource.to.split('\\').join('/')
    )
  )
}

describe('packaged runtime peer dependencies', () => {
  it('copies a required peer the project tree resolves (undici for @slack/socket-mode)', () => {
    // Mutation: traverse `dependencies` only → @slack/socket-mode is copied, then the packaged app
    // dies on require('undici') the moment the Slack transport loads.
    expect(resourcePaths('linux').has('node_modules/undici')).toBe(true)
  })

  it('treats an optional peer as dev-tree convenience, not packaged runtime', () => {
    // ws lists bufferutil/utf-8-validate, and i18next lists typescript, as optional peers; the
    // packaged runtime must not grow a native addon or a compiler just because dev has one.
    const resources = resourcePaths('linux')
    expect(resources.has('node_modules/bufferutil')).toBe(false)
    expect(resources.has('node_modules/utf-8-validate')).toBe(false)
    expect(resources.has('node_modules/typescript')).toBe(false)
  })

  it('copies a required peer through a package pnpm resolves inside its virtual store', () => {
    // @anthropic-ai/claude-agent-sdk peer-depends on the MCP SDK; pnpm materializes it beside the
    // package in the store, so the flat packaged tree must carry it too.
    // Mutation: traverse `dependencies` only → the packaged Claude agent loses its MCP peers.
    expect(resourcePaths('linux').has('node_modules/@modelcontextprotocol/sdk')).toBe(true)
  })

  it('skips a required peer nobody installed instead of failing the copy', () => {
    // The mechanism the real packages rely on: a peer the project cannot resolve at all (dev runs
    // without it) must be skipped, not turn packaging into the first thing that ever needed it.
    expect(() => resourcePaths('linux')).not.toThrow()
  })
})

describe('assertPackagedRuntimePeerClosure', () => {
  it('fails when a resolvable required peer was not copied', async () => {
    const resourcesDir = await mkdtemp(join(tmpdir(), 'orca-runtime-peers-'))
    try {
      const socketMode = join(resourcesDir, 'node_modules', '@slack', 'socket-mode')
      await mkdir(socketMode, { recursive: true })
      await writeFile(
        join(socketMode, 'package.json'),
        JSON.stringify({
          name: '@slack/socket-mode',
          dependencies: {},
          peerDependencies: { undici: '^7.0.0 || ^8.0.0' }
        })
      )
      expect(() => assertPackagedRuntimePeerClosure(resourcesDir)).toThrow(/undici/)
      await mkdir(join(resourcesDir, 'node_modules', 'undici'), { recursive: true })
      expect(() => assertPackagedRuntimePeerClosure(resourcesDir)).not.toThrow()
    } finally {
      await removeTree(resourcesDir)
    }
  })

  it('fails when a copied package lost one of its dependencies', async () => {
    const resourcesDir = await mkdtemp(join(tmpdir(), 'orca-runtime-peers-'))
    try {
      const socketMode = join(resourcesDir, 'node_modules', '@slack', 'socket-mode')
      await mkdir(socketMode, { recursive: true })
      await writeFile(
        join(socketMode, 'package.json'),
        JSON.stringify({
          name: '@slack/socket-mode',
          dependencies: { eventemitter3: '^5' }
        })
      )
      expect(() => assertPackagedRuntimePeerClosure(resourcesDir)).toThrow(/eventemitter3/)
      await mkdir(join(resourcesDir, 'node_modules', 'eventemitter3'), { recursive: true })
      expect(() => assertPackagedRuntimePeerClosure(resourcesDir)).not.toThrow()
    } finally {
      await removeTree(resourcesDir)
    }
  })

  it('tolerates optional peers and peers nobody installed', async () => {
    const resourcesDir = await mkdtemp(join(tmpdir(), 'orca-runtime-peers-'))
    try {
      const ws = join(resourcesDir, 'node_modules', 'ws')
      await mkdir(ws, { recursive: true })
      await writeFile(
        join(ws, 'package.json'),
        JSON.stringify({
          name: 'ws',
          dependencies: {},
          peerDependencies: { bufferutil: '^4.0.1' },
          peerDependenciesMeta: { bufferutil: { optional: true } }
        })
      )
      const claudeSdk = join(resourcesDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk')
      await mkdir(claudeSdk, { recursive: true })
      await writeFile(
        join(claudeSdk, 'package.json'),
        JSON.stringify({
          name: '@anthropic-ai/claude-agent-sdk',
          dependencies: {},
          // A required peer that exists nowhere in the project: the copier was right to skip it.
          peerDependencies: { 'peer-nowhere-installed': '^1.0.0' }
        })
      )
      expect(() => assertPackagedRuntimePeerClosure(resourcesDir)).not.toThrow()
    } finally {
      await removeTree(resourcesDir)
    }
  })

  it('is a no-op before any runtime node_modules exists', async () => {
    const resourcesDir = await mkdtemp(join(tmpdir(), 'orca-runtime-peers-'))
    try {
      expect(existsSync(join(resourcesDir, 'node_modules'))).toBe(false)
      expect(() => assertPackagedRuntimePeerClosure(resourcesDir)).not.toThrow()
    } finally {
      await removeTree(resourcesDir)
    }
  })
})
