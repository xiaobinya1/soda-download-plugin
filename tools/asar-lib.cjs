'use strict'
/* 最小化 asar 读写实现：只支持本插件需要的普通文件/目录（无 unpacked、无 link） */
process.noAsar = true
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const BLOCK = 4194304

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function readHeader(asarPath) {
  const fd = fs.openSync(asarPath, 'r')
  const head = Buffer.alloc(16)
  fs.readSync(fd, head, 0, 16, 0)
  const headerSize = head.readUInt32LE(4)
  const jsonLen = head.readUInt32LE(12)
  const jsonBuf = Buffer.alloc(jsonLen)
  fs.readSync(fd, jsonBuf, 0, jsonLen, 16)
  fs.closeSync(fd)
  return { header: JSON.parse(jsonBuf.toString('utf8')), headerSize, dataStart: 8 + headerSize }
}

function extractAsar(asarPath, destDir) {
  const { header, dataStart } = readHeader(asarPath)
  const fd = fs.openSync(asarPath, 'r')
  try {
    function walk(node, rel) {
      for (const name of Object.keys(node.files)) {
        const e = node.files[name]
        const target = path.join(destDir, rel, name)
        if (e.files) {
          fs.mkdirSync(target, { recursive: true })
          walk(e, path.join(rel, name))
        } else {
          fs.mkdirSync(path.dirname(target), { recursive: true })
          const size = e.size
          const off = Number(e.offset)
          const buf = Buffer.alloc(size)
          if (size > 0) fs.readSync(fd, buf, 0, size, dataStart + off)
          fs.writeFileSync(target, buf)
        }
      }
    }
    walk(header, '')
  } finally {
    fs.closeSync(fd)
  }
}

function packAsar(srcDir, outPath) {
  const parts = []
  let offset = 0

  function build(dir) {
    const node = { files: {} }
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const ent of entries) {
      const abs = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        node.files[ent.name] = build(abs)
      } else if (ent.isFile()) {
        const data = fs.readFileSync(abs)
        const integrity = { algorithm: 'SHA256', hash: sha256(data), blockSize: BLOCK, blocks: [] }
        for (let i = 0; i < data.length; i += BLOCK) {
          integrity.blocks.push(sha256(data.subarray(i, Math.min(i + BLOCK, data.length))))
        }
        if (!integrity.blocks.length) integrity.blocks.push(sha256(Buffer.alloc(0)))
        node.files[ent.name] = { size: data.length, offset: String(offset), integrity: integrity }
        offset += data.length
        parts.push(data)
      }
    }
    return node
  }

  const header = build(srcDir)
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8')
  const pad = (4 - (jsonBuf.length % 4)) % 4
  const payloadSize = 4 + jsonBuf.length + pad
  const headerSize = 4 + payloadSize
  const head = Buffer.alloc(16)
  head.writeUInt32LE(4, 0)
  head.writeUInt32LE(headerSize, 4)
  head.writeUInt32LE(payloadSize, 8)
  head.writeUInt32LE(jsonBuf.length, 12)
  const padBuf = Buffer.alloc(pad)
  const out = Buffer.concat([head, jsonBuf, padBuf].concat(parts))
  fs.writeFileSync(outPath, out)
  return { files: Object.keys(header.files).length, bytes: out.length }
}

module.exports = { extractAsar, packAsar, readHeader, sha256 }
