import { createServer, type Server } from 'node:net'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { reclaimProvenDeadEndpoint } from './daemon-endpoint-reclaim'

const unixOnly = process.platform === 'win32' ? it.skip : it

let dir: string | null = null
let server: Server | null = null

function socketPathIn(): string {
  dir ??= mkdtempSync(join(tmpdir(), 'orca-reclaim-'))
  return join(dir, 'daemon-v1.sock')
}

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()))
    server = null
  }
  if (dir) {
    rmSync(dir, { recursive: true, force: true })
    dir = null
  }
})

describe('reclaimProvenDeadEndpoint', () => {
  unixOnly('removes an entry the probe proved dead', async () => {
    // A leftover entry that cannot serve a connection: a plain file answers ENOTSOCK (macOS) or
    // ECONNREFUSED (Linux), the same verdict a socket file with no listener gets.
    const path = socketPathIn()
    writeFileSync(path, '')

    await expect(reclaimProvenDeadEndpoint(path)).resolves.toBe(true)
    expect(existsSync(path)).toBe(false)
  })

  unixOnly('leaves a live endpoint alone', async () => {
    const path = socketPathIn()
    server = createServer()
    await new Promise<void>((resolve) => server?.listen(path, resolve))

    await expect(reclaimProvenDeadEndpoint(path)).resolves.toBe(false)
    expect(existsSync(path)).toBe(true)
  })

  unixOnly('leaves an endpoint whose probe proved nothing alone', async () => {
    const path = socketPathIn()
    writeFileSync(path, '')

    // An inconclusive probe must never authorize removal, whatever the entry looks like.
    await expect(reclaimProvenDeadEndpoint(path, async () => 'unknown')).resolves.toBe(false)
    expect(existsSync(path)).toBe(true)
  })

  unixOnly('refuses when the entry appeared while the probe ran', async () => {
    const path = socketPathIn()

    const reclaimed = await reclaimProvenDeadEndpoint(path, async () => {
      // The probe judged an absent name; a racing daemon published one behind its verdict.
      writeFileSync(path, 'fresh')
      return 'refused'
    })

    expect(reclaimed).toBe(false)
    expect(existsSync(path)).toBe(true)
  })

  unixOnly('reports false when there is nothing to remove', async () => {
    await expect(reclaimProvenDeadEndpoint(socketPathIn())).resolves.toBe(false)
  })
})
