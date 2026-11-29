#!/usr/bin/env node
// Read an Electron `.asar` archive and write its files to a directory. Files the archive marks
// `unpacked` are skipped here: they live in `<archive>.unpacked/` and must be copied on top
// afterwards, which keeps the extracted tree byte-for-byte what Electron would see.
import { writeFileSync, mkdirSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'

const [archive, outDir] = process.argv.slice(2)
if (!archive || !outDir) {
  console.error('usage: node asar-extract.mjs <archive.asar> <outDir>')
  process.exit(2)
}

const fd = openSync(archive, 'r')
// Layout: [u32 pickleSize=4][u32 headerSize][u32 blockSize][u32 jsonLen][json…pad][file data…].
// File entries' offsets are relative to the start of the file data (8 + headerSize).
const head = Buffer.alloc(16)
readSync(fd, head, 0, 16, 0)
const sizePickle = head.readUInt32LE(0)
const headerSize = head.readUInt32LE(4)
const jsonLen = head.readUInt32LE(12)
if (sizePickle !== 4) {
  throw new Error(`unexpected asar header pickle size ${String(sizePickle)}`)
}
const headerBuf = Buffer.alloc(jsonLen)
readSync(fd, headerBuf, 0, jsonLen, 16)
const header = JSON.parse(headerBuf.toString('utf8'))
const base = 8 + headerSize

let written = 0
let skippedUnpacked = 0
function walk(node, dir) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const target = join(dir, name)
    if (entry.files) {
      mkdirSync(target, { recursive: true })
      walk(entry, target)
      continue
    }
    if (entry.unpacked) {
      skippedUnpacked += 1
      continue
    }
    const buffer = Buffer.alloc(entry.size)
    let read = 0
    while (read < entry.size) {
      const n = readSync(fd, buffer, read, entry.size - read, base + Number(entry.offset) + read)
      if (n <= 0) {
        throw new Error(`short read in ${name}`)
      }
      read += n
    }
    writeFileSync(target, buffer)
    written += 1
  }
}

mkdirSync(outDir, { recursive: true })
walk(header, outDir)
closeSync(fd)
console.log(JSON.stringify({ extracted: written, unpackedSkipped: skippedUnpacked }))
