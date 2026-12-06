import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { placePinnedRuntime } from './build-orcad-node.mjs'

const directories = []
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'orcad-runtime-place-'))
  directories.push(directory)
  const source = join(directory, 'source-node')
  const destination = join(directory, 'runtime', 'node')
  const bytes = Buffer.from('pinned executable bytes')
  writeFileSync(source, bytes, { mode: 0o600 })
  mkdirSync(join(directory, 'runtime'))
  return {
    source,
    destination,
    bytes,
    hash: createHash('sha256').update(bytes).digest('hex')
  }
}

it('reuses a destination that already hashes to the pin without rewriting it', async () => {
  const { source, destination, bytes, hash } = fixture()
  writeFileSync(destination, bytes, { mode: 0o644 })
  const copy = vi.fn()
  const ensure = vi.fn(async () => source)

  expect(await placePinnedRuntime(ensure, destination, hash, copy)).toBe(destination)
  expect(ensure).toHaveBeenCalledOnce()
  expect(copy).not.toHaveBeenCalled()
  expect(readFileSync(destination)).toEqual(bytes)
  if (process.platform !== 'win32') {
    expect(statSync(destination).mode & 0o777).toBe(0o755)
  }
})

it('copies a fresh executable when the destination is missing or no longer hashes to the pin', async () => {
  const { source, destination, bytes, hash } = fixture()
  const copy = vi.fn(async (from, to) => writeFileSync(to, readFileSync(from)))
  const ensure = vi.fn(async () => source)

  expect(await placePinnedRuntime(ensure, destination, hash, copy)).toBe(destination)
  expect(copy).toHaveBeenCalledWith(source, destination)

  writeFileSync(destination, 'stale bytes')
  expect(await placePinnedRuntime(ensure, destination, hash, copy)).toBe(destination)
  expect(copy).toHaveBeenCalledTimes(2)
  expect(readFileSync(destination)).toEqual(bytes)
})

it('refuses an in-place pin whose hash is stale without deleting the only copy', async () => {
  const { destination } = fixture()
  writeFileSync(destination, 'stale bytes')
  const copy = vi.fn()
  // The cache dir was pointed at the slot itself: source and destination are the same file, so a
  // stale hash has no second copy to restore from.
  await expect(
    placePinnedRuntime(
      async () => destination,
      destination,
      createHash('sha256').update('expected bytes').digest('hex'),
      copy
    )
  ).rejects.toThrow(/restore from/)
  expect(copy).not.toHaveBeenCalled()
  expect(readFileSync(destination)).toEqual(Buffer.from('stale bytes'))
})

it('accepts an in-place pin that already matches without copying', async () => {
  const { destination, bytes, hash } = fixture()
  writeFileSync(destination, bytes)
  const copy = vi.fn()
  expect(await placePinnedRuntime(async () => destination, destination, hash, copy)).toBe(
    destination
  )
  expect(copy).not.toHaveBeenCalled()
  if (process.platform !== 'win32') {
    expect(statSync(destination).mode & 0o777).toBe(0o755)
  }
})
