#!/usr/bin/env node
// Test-artifact patch: point a packaged app's `out/main` at the files on disk
// (`app.asar.unpacked/out/main`) instead of the copies packed inside `app.asar`, without touching
// any packed bytes: the archive's JSON header is rewritten in place inside its existing slot.
//
// Why: the main entry is packed in a release build, so a rebuilt `out/main` (entry + chunks with
// new hashed names) cannot be swapped by copying files alone — Electron resolves through the
// header, and entries for the new chunk names do not exist. Marking the entry and every chunk
// `unpacked` makes Electron read them from `app.asar.unpacked`, where the rebuilt files live.
//
// Usage: node asar-remap-main.mjs <app.asar> <dir containing out/main to point at>
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BLOCK = 4_194_304

function integrityOf(path) {
  const body = readFileSync(path)
  const blocks = []
  for (let offset = 0; offset < body.length; offset += BLOCK) {
    blocks.push(
      createHash('sha256')
        .update(body.subarray(offset, offset + BLOCK))
        .digest('hex')
    )
  }
  return {
    algorithm: 'SHA256',
    hash: createHash('sha256').update(body).digest('hex'),
    blockSize: BLOCK,
    blocks
  }
}

const [asarPath, mainDir] = process.argv.slice(2)
if (!asarPath || !mainDir) {
  console.error('usage: node asar-remap-main.mjs <path/to/app.asar> <out/main dir>')
  process.exit(2)
}

const archive = readFileSync(asarPath)
const jsonLen = archive.readUInt32LE(12)
const header = JSON.parse(archive.subarray(16, 16 + jsonLen).toString('utf8'))
const main = header.files.out.files.main
const index = main.files['index.js']
if (!index) {
  throw new Error('out/main/index.js is not in this archive')
}

// The main entry: read from disk. `unpacked` entries carry size only; `offset` addresses packed data.
// Integrity is mandatory — Electron's `integrityInAsarArchive` check faults on an unpacked file that
// has no matching hash — so every remapped file takes the hash of the file now on disk.
const indexSize = statSync(join(mainDir, 'index.js')).size
index.size = indexSize
index.unpacked = true
index.integrity = integrityOf(join(mainDir, 'index.js'))
delete index.offset

// Every chunk in the entry's transitive require closure — index.js → chunks → chunks. The header
// slot is a fixed length and an integrity block per file costs bytes, so listing strictly what can
// be required keeps the header under the old chunk count while never pointing at a missing name.
const chunksDir = join(mainDir, 'chunks')
const referenced = new Set()
const queue = [
  ...readFileSync(join(mainDir, 'index.js'), 'utf8').matchAll(/require\("\.\/chunks\/([^"]+)"\)/g)
].map((match) => match[1])
while (queue.length > 0) {
  const name = queue.pop()
  if (referenced.has(name)) {
    continue
  }
  referenced.add(name)
  let body
  try {
    body = readFileSync(join(chunksDir, name), 'utf8')
  } catch {
    continue
  }
  for (const match of body.matchAll(/require\("\.\/([^"/]+\.js)"\)/g)) {
    if (!referenced.has(match[1])) {
      queue.push(match[1])
    }
  }
}
const chunkFiles = {}
for (const name of referenced) {
  chunkFiles[name] = {
    size: statSync(join(chunksDir, name)).size,
    unpacked: true,
    integrity: integrityOf(join(chunksDir, name))
  }
}
const replaced = Object.keys(main.files.chunks?.files ?? {}).length
main.files.chunks = { files: chunkFiles }

const jsonBytes = Buffer.from(JSON.stringify(header), 'utf8')
if (jsonBytes.length > jsonLen) {
  throw new Error(`new header (${jsonBytes.length} bytes) does not fit the slot (${jsonLen} bytes)`)
}
const out = Buffer.from(archive)
Buffer.alloc(jsonLen).copy(out, 16)
jsonBytes.copy(out, 16)
out.writeUInt32LE(jsonBytes.length, 12)
writeFileSync(asarPath, out)

const check = JSON.parse(
  readFileSync(asarPath)
    .subarray(16, 16 + jsonBytes.length)
    .toString('utf8')
)
console.log(
  JSON.stringify({
    indexUnpacked: check.files.out.files.main.files['index.js'].unpacked === true,
    indexSize,
    chunkEntries: Object.keys(check.files.out.files.main.files.chunks.files).length,
    chunksReplaced: replaced,
    slotUsed: `${String(jsonBytes.length)}/${String(jsonLen)}`
  })
)
