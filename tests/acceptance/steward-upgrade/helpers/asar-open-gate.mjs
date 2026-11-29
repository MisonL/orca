#!/usr/bin/env node
// Test-artifact patch: open the C-M4-21 gate inside a packaged app.asar WITHOUT repacking, by
// flipping the 17 bytes of the only `e=>e!==`update-continuity`` comparison in out/main/index.js to
// a literal no prerequisite equals. Same byte length, so the archive header and every offset stay
// valid; it is a test-machine artifact patch, never a product change.
import { readFileSync, writeFileSync } from 'node:fs'

const [asarPath] = process.argv.slice(2)
if (!asarPath) {
  console.error('usage: node asar-open-gate.mjs <path/to/app.asar>')
  process.exit(2)
}
const buf = readFileSync(asarPath)
const headerSize = buf.readUInt32LE(4)
const jsonLen = buf.readUInt32LE(12)
const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'))
const base = 8 + headerSize
const entry = header.files.out.files.main.files['index.js']
if (!entry || typeof entry.size !== 'number') {
  throw new Error('out/main/index.js not in this archive')
}
const start = base + Number(entry.offset)
const size = entry.size
const body = buf.subarray(start, start + size)

const needle = Buffer.from('e=>e!==`update-continuity`')
const first = body.indexOf(needle)
if (first === -1) {
  throw new Error('the gate filter was not found in out/main/index.js')
}
if (body.includes(needle, first + 1)) {
  throw new Error('the gate filter appears more than once')
}

const literalAt = start + first + Buffer.byteLength('e=>e!==`')
buf.fill(0x78 /* "x" */, literalAt, literalAt + Buffer.byteLength('update-continuity'))
writeFileSync(asarPath, buf)

const check = readFileSync(asarPath).subarray(start, start + size)
const remaining = check.toString('latin1').split('`update-continuity`').length - 1
console.log(JSON.stringify({ patchedAt: literalAt, size, remainingListEntries: remaining }))
