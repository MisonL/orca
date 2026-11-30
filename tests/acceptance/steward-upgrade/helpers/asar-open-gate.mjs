#!/usr/bin/env node
// Test-artifact patch: open the C-M4-21 gate inside a packaged app WITHOUT repacking.
//
// Two builds exist in the wild and the patch must open both, always in place and always at the
// same byte length (so the asar header and every packed offset stay valid):
//   - closed gate: `IN_PLACE` is filtered out of a list, `e=>e!==`update-continuity`` — flip the
//     literal to a name no prerequisite equals.
//   - open gate: `IN_PLACE = new Set([...])` already, and the list *is* the set it contains —
//     the gate is a `filter(t=>!e.has(t))` of that same list. Overwrite the list's own
//     `update-continuity` literal with the same-length placeholder: no entry now matches it, so
//     the filter stops excluding it.
// `out/main/index.js` may be packed (the copy inside the archive) or unpacked (a file beside it);
// pass whichever the app reads.
//
// Usage: node asar-open-gate.mjs <path/to/app.asar>
//        node asar-open-gate.mjs <path/to/Resources/app.asar.unpacked/out/main/index.js>
import { readFileSync, writeFileSync } from 'node:fs'

const PLACEHOLDER = 'xxxxxxxxxxxxxxxxx' // same byte length as `update-continuity` (17)
const [target] = process.argv.slice(2)
if (!target) {
  console.error('usage: node asar-open-gate.mjs <app.asar | out/main/index.js>')
  process.exit(2)
}

if (target.endsWith('.js')) {
  openUnpacked(target)
} else {
  openPacked(target)
}

function openUnpacked(path) {
  const text = readFileSync(path, 'utf8')
  const length = Buffer.byteLength('`update-continuity`')
  if (text.split('`update-continuity`').length - 1 !== 1) {
    throw new Error(`expected exactly one \`update-continuity\` literal in ${path}`)
  }
  writeFileSync(path, text.replace('`update-continuity`', `\`${PLACEHOLDER}\``))
  const check = readFileSync(path)
  console.log(
    JSON.stringify({
      target: path,
      patchedBytes: length,
      remainingListEntries: check.toString('utf8').split('`update-continuity`').length - 1
    })
  )
}

function openPacked(path) {
  const buf = readFileSync(path)
  const headerSize = buf.readUInt32LE(4)
  const jsonLen = buf.readUInt32LE(12)
  const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'))
  const base = 8 + headerSize
  const entry = header.files.out.files.main.files['index.js']
  if (!entry || typeof entry.size !== 'number') {
    throw new Error('out/main/index.js not in this archive')
  }
  if (entry.unpacked === true) {
    throw new Error('out/main/index.js is unpacked in this archive; pass its file path')
  }
  const start = base + Number(entry.offset)
  const size = entry.size
  const body = buf.subarray(start, start + size)

  // Closed form takes priority: it is the only build where `IN_PLACE` drops this prerequisite.
  const closed = Buffer.from('e=>e!==`update-continuity`')
  const first = body.indexOf(closed)
  const at = first === -1 ? body.indexOf(Buffer.from('`update-continuity`')) : first
  if (at === -1) {
    throw new Error('the gate filter was not found in out/main/index.js')
  }
  if (body.includes(Buffer.from('`update-continuity`'), at + 1)) {
    throw new Error('the gate literal appears more than once')
  }

  const literalAt = start + at + (first === -1 ? 0 : Buffer.byteLength('e=>e!==`')) + 1
  buf.fill(0x78 /* "x" */, literalAt, literalAt + 'update-continuity'.length)
  writeFileSync(path, buf)

  const check = readFileSync(path).subarray(start, start + size)
  console.log(
    JSON.stringify({
      target: path,
      form: first === -1 ? 'open-set' : 'closed-filter',
      patchedAt: literalAt,
      size,
      remainingListEntries: check.toString('latin1').split('`update-continuity`').length - 1
    })
  )
}
