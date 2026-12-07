/**
 * memory-transfer Host half.
 *
 * Two authenticated routes:
 *   GET  /api/memory-transfer.export?sessionId=<id>&includeDescendants=true
 *        Streams a ZIP holding the Session's physical log files (plus child
 *        Sessions) and a manifest describing them.
 *   POST /api/memory-transfer.import
 *        Accepts such a ZIP (or a ZIP produced by the built-in
 *        "Download session log"), writes each Session back into this
 *        installation's session root, and rewrites a header cwd that does not
 *        exist here to a directory under this machine's default workspace.
 *
 * Imported Sessions become durable files. The workspace registry accounts
 * Sessions at startup, so the User restarts DeepSeek Harness to see them.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync, inflateRawSync } from 'node:zlib'

const EXPORT_PATH = '/api/memory-transfer.export'
const IMPORT_PATH = '/api/memory-transfer.import'
const LIST_PATH = '/api/memory-transfer.list'
const ZSTD_MAGIC = 0xFD2FB528
const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }
const FRAME_BYTES = 128 * 1024
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024

// ---------------------------------------------------------------------------
// CRC32 + minimal ZIP container (store method; entries are already compressed)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(10, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(10, 4)
    central.writeUInt16LE(10, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + data.length
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, ...centrals, end])
}

function readZip(buffer) {
  const eocdMin = Math.max(0, buffer.length - 65557)
  let eocd = -1
  for (let i = buffer.length - 22; i >= eocdMin; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（找不到中央目录）')
  const count = buffer.readUInt16LE(eocd + 10)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  const entries = []
  let cursor = centralOffset
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 中央目录损坏')
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength
    if (name.endsWith('/')) continue
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = inflateRawSync(raw)
    else throw new Error(`不支持的 ZIP 压缩方式 ${method}（${name}）`)
    entries.push({ name, data })
  }
  return entries
}

// ---------------------------------------------------------------------------
// Zstandard frame helpers (the same container the JSONL session backend uses)
// ---------------------------------------------------------------------------
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`Zstandard 帧校验失败 @${offset}`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error(`Zstandard 块类型非法 @${offset - 3}`)
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/** Split plaintext JSONL into: one header-line frame, then bounded event frames. */
function compressJsonl(text) {
  const newline = text.indexOf('\n')
  if (newline < 0) throw new Error('会话日志缺少头行')
  const headerLine = text.slice(0, newline + 1)
  const rest = Buffer.from(text.slice(newline + 1), 'utf8')
  const frames = [zstdCompressSync(Buffer.from(headerLine, 'utf8'), ZSTD_OPTIONS)]
  for (let offset = 0; offset < rest.length; offset += FRAME_BYTES) {
    frames.push(zstdCompressSync(rest.subarray(offset, offset + FRAME_BYTES), ZSTD_OPTIONS))
  }
  return Buffer.concat(frames)
}

function headerOfZstd(raw) {
  const { frames, tornStart } = scanZstdFrames(raw)
  if (frames.length === 0) throw new Error('会话文件没有完整的 Zstandard 帧')
  if (tornStart !== undefined) throw new Error('会话文件末尾有未完成帧')
  const plain = zstdDecompressSync(raw.subarray(frames[0].start, frames[0].end))
  if (plain.at(-1) !== 0x0A) throw new Error('会话首帧不是完整的一行')
  return { header: JSON.parse(plain.toString('utf8')), frames }
}

function rewriteZstdHeader(raw, newCwd) {
  const { header, frames } = headerOfZstd(raw)
  header.cwd = newCwd
  const frame = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'), ZSTD_OPTIONS)
  return Buffer.concat([frame, raw.subarray(frames[0].end)])
}

function parsePlainHeader(raw) {
  const text = raw.toString('utf8')
  const newline = text.indexOf('\n')
  if (newline < 0) throw new Error('会话日志缺少头行')
  return { header: JSON.parse(text.slice(0, newline)), rest: text.slice(newline + 1) }
}

function rewritePlainHeader(raw, newCwd) {
  const { header, rest } = parsePlainHeader(raw)
  header.cwd = newCwd
  return Buffer.from(JSON.stringify(header) + '\n' + rest, 'utf8')
}

// ---------------------------------------------------------------------------
// DSH path rules (must match dsh-session-persistence-jsonl/format.ts exactly)
// ---------------------------------------------------------------------------
function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

// ---------------------------------------------------------------------------
// Host-shared helpers
// ---------------------------------------------------------------------------
function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  return path.join(process.env.USERPROFILE ?? os.homedir(), '.dsh')
}

function isDirectory(candidate) {
  try { return fs.statSync(candidate).isDirectory() } catch { return false }
}

function writeFileAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = `${target}.mt-tmp-${process.pid}`
  fs.writeFileSync(temp, data)
  fs.renameSync(temp, target)
}

/** Detect the session-root physical encoding from existing artifacts (zstd by default). */
function detectEncoding(sessionsRoot) {
  try {
    for (const project of fs.readdirSync(sessionsRoot)) {
      const projectPath = path.join(sessionsRoot, project)
      if (!isDirectory(projectPath)) continue
      for (const session of fs.readdirSync(projectPath)) {
        const sessionPath = path.join(projectPath, session)
        if (!isDirectory(sessionPath)) continue
        for (const file of fs.readdirSync(sessionPath)) {
          if (/\.jsonl\.zstd$/.test(file)) return 'zstd'
          if (/\.jsonl$/.test(file)) return 'none'
        }
      }
    }
  } catch { /* absent root: keep the default */ }
  return 'zstd'
}

function fallbackDirectory(ctx) {
  const workingDirectory = ctx.get('workingDirectory')
  const configured = workingDirectory?.defaultDirectory
  if (typeof configured === 'string' && configured.length > 0) return configured
  return os.homedir()
}

/**
 * Keep the original cwd when this machine has that directory; otherwise place
 * the Session under the default workspace using the final path segment, so
 * sessions keep a recognizable project grouping.
 */
function resolveTargetCwd(originalCwd, root, createdDirectories) {
  if (typeof originalCwd === 'string' && isDirectory(originalCwd)) return originalCwd
  const trimmed = typeof originalCwd === 'string' ? originalCwd.replace(/[/\\]+$/, '') : ''
  const base = trimmed.length > 0 ? trimmed.split(/[/\\]/).pop() : 'imported'
  const candidate = path.join(root, base)
  if (!isDirectory(candidate)) {
    try {
      fs.mkdirSync(candidate, { recursive: true })
      createdDirectories.push(candidate)
    } catch {
      return root
    }
  }
  return candidate
}

function sessionFileOf(entry) {
  return /(^|\/)session\.(v\d+\.)?jsonl(\.zstd)?$/i.test(entry.name)
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------
export const name = 'memory-transfer'
export const inject = ['connection']

export function apply(ctx, config = {}) {
  const maxUploadBytes = Number(config?.maxUploadBytes) || MAX_UPLOAD_BYTES

  ctx.effect(() => ctx.connection.fetch.register({
    path: LIST_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: () => listResponse(ctx),
  }), 'memory-transfer: list route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: EXPORT_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: (request) => exportResponse(ctx, request),
  }), 'memory-transfer: export route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: IMPORT_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) => importResponse(ctx, request, maxUploadBytes),
  }), 'memory-transfer: import route')

  ctx.logger?.info?.('memory-transfer: ready')
}

/** Read the projected titles of stored Sessions from this installation's cache. */
function readTitles() {
  const titles = new Map()
  const dir = path.join(dshHome(), 'storages', 'session_projcache', 'sessions')
  let names = []
  try { names = fs.readdirSync(dir) } catch { return titles }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      const title = record?.record?.rows?.title?.val
      if (typeof title === 'string' && title.length > 0) titles.set(name.slice(0, -5), title)
    } catch { /* a damaged cache shard only costs one title */ }
  }
  return titles
}

async function listResponse(ctx) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return Response.json({ ok: false, error: '会话存储不可用' }, { status: 500 })
  try {
    const titles = readTitles()
    const sessions = (await persistence.list())
      .filter((snapshot) => snapshot.header.parentSession === undefined)
      .map((snapshot) => ({
        id: snapshot.header.id,
        title: titles.get(snapshot.header.id) ?? null,
        cwd: snapshot.header.cwd ?? null,
        createdAt: snapshot.header.createdAt,
        bytes: snapshot.sizeBytes ?? 0,
      }))
      .sort((left, right) => right.createdAt - left.createdAt)
    return Response.json({ ok: true, sessions })
  } catch (error) {
    return Response.json({ ok: false, error: String(error?.message ?? error) }, { status: 500 })
  }
}

async function exportResponse(ctx, request) {
  const url = new URL(request.url)
  const single = url.searchParams.get('sessionId')
  const many = url.searchParams.get('sessionIds')
  const includeDescendants = url.searchParams.get('includeDescendants') !== 'false'
  const roots = (many !== null ? many.split(',') : single !== null ? [single] : [])
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
  if (roots.length === 0) return new Response('missing sessionId', { status: 400 })
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return new Response('session persistence is unavailable', { status: 500 })

  try {
    // Make a live Session's newest events durable before reading its file.
    const sessions = ctx.get('sessions')
    for (const id of roots) {
      const live = sessions?.get(id)
      if (live) await sessions.flush(live)
    }

    const snapshots = await persistence.list()
    const byId = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
    const childrenOf = new Map()
    for (const snapshot of snapshots) {
      const parent = snapshot.header.parentSession
      if (parent === undefined) continue
      childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), snapshot])
    }

    const selected = new Map()
    for (const rootId of roots) {
      const root = byId.get(rootId)
      if (!root) continue
      selected.set(`${rootId}\u0000${rootId}`, { rootId, snapshot: root })
      if (!includeDescendants) continue
      const queue = [rootId]
      const seen = new Set([rootId])
      while (queue.length > 0) {
        const current = queue.shift()
        for (const child of childrenOf.get(current) ?? []) {
          if (seen.has(child.header.id)) continue
          seen.add(child.header.id)
          queue.push(child.header.id)
          selected.set(`${rootId}\u0000${child.header.id}`, { rootId, snapshot: child })
        }
      }
    }
    if (selected.size === 0) return new Response('session not found', { status: 404 })

    const headers = {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="dsh-memory-${roots[0]}.zip"`,
      'cache-control': 'no-store',
    }
    // The browser's pre-flight only needs the status and the download headers.
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers })

    const entries = []
    const manifest = { format: 'dsh-memory-transfer/1', exportedAt: new Date().toISOString(), sessions: [] }
    for (const { rootId, snapshot } of selected.values()) {
      const filePath = snapshot.location?.path
      if (!filePath) continue
      const data = fs.readFileSync(filePath)
      const base = path.basename(filePath)
      const isChild = snapshot.header.id !== rootId
      const archivePath = isChild
        ? `sessions/${rootId}/subagents/${snapshot.header.id}/${base}`
        : `sessions/${rootId}/${base}`
      entries.push({ name: archivePath, data })
      manifest.sessions.push({
        id: snapshot.header.id,
        rootId,
        cwd: snapshot.header.cwd ?? null,
        parentSession: snapshot.header.parentSession ?? null,
        createdAt: snapshot.header.createdAt,
        file: archivePath,
        bytes: data.length,
      })
    }
    entries.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })

    return new Response(buildZip(entries), { headers })
  } catch (error) {
    ctx.logger?.warn?.(`memory-transfer: export failed: ${String(error)}`)
    return new Response('export failed', { status: 500 })
  }
}

async function readBoundedBody(request, limit) {
  if (request.body === null) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw new Error(`导入包超过 ${Math.round(limit / 1024 / 1024)} MB 上限`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

async function importResponse(ctx, request, maxUploadBytes) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return Response.json({ ok: false, error: '会话存储不可用' }, { status: 500 })

  let body
  try {
    body = await readBoundedBody(request, maxUploadBytes)
  } catch (error) {
    return Response.json({ ok: false, error: String(error?.message ?? error) }, { status: 413 })
  }

  let entries
  try {
    entries = readZip(body)
  } catch (error) {
    return Response.json({ ok: false, error: String(error?.message ?? error) }, { status: 400 })
  }

  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')
  let manifestTitles = new Map()
  if (manifestEntry) {
    try {
      const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
      for (const session of manifest.sessions ?? []) {
        if (session?.id && session?.title) manifestTitles.set(session.id, String(session.title))
      }
    } catch { /* manifest is advisory */ }
  }

  const sessionsRoot = path.join(dshHome(), 'sessions')
  const encoding = detectEncoding(sessionsRoot)
  const root = fallbackDirectory(ctx)
  const createdDirectories = []
  const imported = []
  const skipped = []
  let attachmentsSkipped = 0

  let knownIds = new Set()
  try {
    knownIds = new Set((await persistence.list()).map((snapshot) => snapshot.header.id))
  } catch { /* fall back to no dedupe knowledge */ }

  for (const entry of entries) {
    if (/^(media|files)\//.test(entry.name)) { attachmentsSkipped += 1; continue }
    if (!sessionFileOf(entry)) continue
    try {
      const isZstd = /\.zstd$/i.test(entry.name)
      const raw = entry.data
      const header = isZstd ? headerOfZstd(raw).header : parsePlainHeader(raw).header
      if (header?.type !== 'session' || typeof header.id !== 'string') {
        skipped.push({ file: entry.name, reason: '不是会话文件' })
        continue
      }
      if (knownIds.has(header.id)) {
        skipped.push({ id: header.id, reason: '本机已存在该会话' })
        continue
      }
      const targetCwd = resolveTargetCwd(header.cwd, root, createdDirectories)
      // Rewrite the header cwd only when it would not resolve on this machine.
      const cwdChanged = targetCwd !== header.cwd
      let data
      const suffix = encoding === 'zstd' ? '.jsonl.zstd' : '.jsonl'
      const version = /session\.(v\d+)\./.exec(entry.name)?.[1] ?? 'v4'
      if (isZstd) {
        data = cwdChanged ? rewriteZstdHeader(raw, targetCwd) : raw
        if (encoding === 'none') {
          // The deployment stores plaintext; decompress every frame.
          const text = decompressFramesToText(raw)
          data = cwdChanged ? rewritePlainHeader(Buffer.from(text), targetCwd) : Buffer.from(text)
        }
      } else {
        data = encoding === 'zstd'
          ? compressJsonl(cwdChanged ? rewritePlainHeader(raw, targetCwd).toString('utf8') : raw.toString('utf8'))
          : Buffer.from(cwdChanged ? rewritePlainHeader(raw, targetCwd) : raw)
      }
      const fileName = `session.${version}${suffix}`
      const relative = path.join(projectKey(targetCwd), encodeSegment(header.id), fileName)
      writeFileAtomic(path.join(sessionsRoot, relative), data)
      imported.push({
        id: header.id,
        title: manifestTitles.get(header.id) ?? null,
        from: header.cwd ?? null,
        to: targetCwd,
        file: relative,
      })
    } catch (error) {
      skipped.push({ file: entry.name, reason: String(error?.message ?? error) })
    }
  }

  return Response.json({
    ok: imported.length > 0,
    imported,
    skipped,
    createdDirectories,
    attachmentsSkipped,
    restartRequired: true,
    note: '重启 DeepSeek Harness 后，导入的会话会出现在侧边栏。',
  })
}

function decompressFramesToText(raw) {
  const { frames } = scanZstdFrames(raw)
  const parts = frames.map((frame) => zstdDecompressSync(raw.subarray(frame.start, frame.end)))
  return Buffer.concat(parts).toString('utf8')
}

/** Internals exposed for the package's own checks; no runtime caller uses them. */
export const __test = {
  buildZip,
  readZip,
  crc32,
  scanZstdFrames,
  compressJsonl,
  headerOfZstd,
  decompressFramesToText,
  rewriteZstdHeader,
  parsePlainHeader,
  rewritePlainHeader,
  encodeSegment,
  projectKey,
  sessionFileOf,
  listResponse,
  exportResponse,
  importResponse,
  dshHome,
}
