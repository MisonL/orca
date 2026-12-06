#!/usr/bin/env node
// Builds one orcad package for a server target and, for the build host's own target, places the
// pinned Node it references at `<out>/../runtimes/node-<sha256>/` (design D2).
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { sha256File } from './update-node-runtime-pin.mjs'
import {
  NODE_RUNTIME_ASSETS,
  NODE_RUNTIME_PIN,
  SERVER_TARGETS
} from '../../src/shared/node-runtime-pin.ts'
import { orcadNodeRuntimeRelativePath } from '../../src/shared/orcad-artifacts.ts'
import { ORCAD_PREBUILDS_DIR } from './build-orcad-prebuilds.mjs'
import { findSlotProblems, readManifest } from './orcad-prebuild-slot-contents.mjs'
import { ensurePinnedNodeExecutable } from './pinned-node-downloads.mjs'
import { runProcessSync } from '@orca/process-host'
import { currentTarget } from './server-build-target.mjs'

const root = resolve(import.meta.dirname, '../..')

function argument(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? null : process.argv[index + 1]
}

/** Where a package in `outputDir` finds its runtime; mirrors the host store's layout. */
export function packagedNodeRuntimePath(outputDir, target) {
  return join(
    outputDir,
    ...orcadNodeRuntimeRelativePath(target, NODE_RUNTIME_ASSETS[target].executableSha256)
  )
}

/**
 * Put the pinned runtime at `destination`. A destination that still hashes to the pin is kept as
 * is: on slow disks rewriting 125 MB per build made the packaged smoke tests miss their deadline.
 * Anything else is removed first so a partial copy can never be mistaken for the real binary.
 */
export async function placePinnedRuntime(ensure, destination, sha256, copy = copyFileSync) {
  const source = await ensure()
  if (resolve(source) === resolve(destination)) {
    // The cache dir was pointed at the slot itself: source and destination are one file, so a
    // stale hash has no second copy to restore from — deleting first would destroy the only one.
    if ((await sha256File(destination)) !== sha256) {
      throw new Error(
        `Pinned Node runtime at ${destination} does not match its pin and is its own source; no copy to restore from`
      )
    }
    if (!process.platform.startsWith('win')) {
      chmodSync(destination, 0o755)
    }
    return destination
  }
  if (existsSync(destination) && (await sha256File(destination)) === sha256) {
    if (!process.platform.startsWith('win')) {
      chmodSync(destination, 0o755)
    }
    return destination
  }
  mkdirSync(dirname(destination), { recursive: true })
  rmSync(destination, { force: true })
  copy(source, destination)
  if ((await sha256File(destination)) !== sha256) {
    rmSync(destination, { force: true })
    throw new Error(`Node executable changed while copying ${source} to ${destination}`)
  }
  if (!process.platform.startsWith('win')) {
    chmodSync(destination, 0o755)
  }
  return destination
}

async function placeRuntime(outputDir, target) {
  const asset = NODE_RUNTIME_ASSETS[target]
  const destination = packagedNodeRuntimePath(outputDir, target)
  await placePinnedRuntime(
    () => ensurePinnedNodeExecutable({ target }),
    destination,
    asset.executableSha256
  )
  if (!target.startsWith('win32-')) {
    chmodSync(destination, 0o755)
  }
  const version = runProcessSync({ program: destination, args: ['--version'] })
  if (version.code !== 0 || version.stdout.trim() !== `v${NODE_RUNTIME_PIN.version}`) {
    throw new Error(
      `Expected Node v${NODE_RUNTIME_PIN.version} at ${destination}, got ${version.stdout.trim() || version.stderr.trim()}`
    )
  }
  return destination
}

/** A missing host slot is built here, so `pnpm build:orcad` needs no separate prebuild step. */
function ensurePrebuildSlot(target, isCurrent) {
  if (findSlotProblems(readManifest(ORCAD_PREBUILDS_DIR), ORCAD_PREBUILDS_DIR, [target]).length) {
    if (!isCurrent) {
      throw new Error(
        `No verified node-pty prebuild for ${target} in ${ORCAD_PREBUILDS_DIR}; build it on a ${target} runner`
      )
    }
    const result = runProcessSync({
      program: process.execPath,
      args: [join(root, 'config/scripts/build-orcad-prebuilds.mjs'), `--slot=${target}`],
      cwd: root,
      stdio: 'inherit',
      timeoutMs: null
    })
    if (result.code !== 0) {
      throw new Error(`node-pty prebuild for ${target} failed with exit ${result.code}`)
    }
  }
}

async function main() {
  const target = argument('--target') ?? currentTarget()
  if (!SERVER_TARGETS.includes(target)) {
    throw new Error(`Unsupported server target: ${target}`)
  }
  const outputDir = resolve(argument('--out-dir') ?? join(root, 'out', 'orcad'))
  const isCurrent = target === currentTarget()
  ensurePrebuildSlot(target, isCurrent)
  const runtimePath = isCurrent ? await placeRuntime(outputDir, target) : null
  const result = runProcessSync({
    program: process.execPath,
    args: [join(root, 'config/scripts/build-orcad.mjs')],
    cwd: root,
    env: {
      ...process.env,
      ORCAD_BUILD_TARGET: target,
      ORCAD_OUT_DIR: outputDir,
      ORCAD_PREBUILDS_DIR: ORCAD_PREBUILDS_DIR,
      ...(runtimePath ? { ORCAD_NODE_RUNTIME_PATH: runtimePath } : {})
    },
    stdio: 'inherit',
    timeoutMs: null
  })
  if (result.code !== 0) {
    process.exit(result.code ?? 1)
  }
  if (runtimePath && !existsSync(runtimePath)) {
    throw new Error(`build-orcad removed the runtime at ${runtimePath}`)
  }
}

if (process.argv[1]?.endsWith('build-orcad-node.mjs')) {
  await main()
}
