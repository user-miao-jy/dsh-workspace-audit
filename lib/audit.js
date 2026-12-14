// Read-only workspace usage audit.
//
// The evidence comes from DSH's own session logs: every user message and every
// tool-call argument is scanned for workspace paths and glob patterns. A file
// counts as "used" when its path (relative to the workspace) or a glob that
// matches it appears there. Files that only show up in tool output (directory
// listings, grep results) are reported as "listed", which is not usage.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIP_MAGIC_MIN = 0x184d2a50
const SKIP_MAGIC_MAX = 0x184d2a5f
const SESSION_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/
const BOUNDARY_RE = /[a-z0-9_.-]/
const DEFAULT_EXCLUDE = ['.git', 'node_modules', '.svn', '.hg']

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function normalizePath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB'
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB'
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB'
  return bytes + ' B'
}

export function formatDate(ms) {
  try {
    return new Date(ms).toLocaleDateString('sv-SE')
  } catch {
    return new Date(ms).toISOString().slice(0, 10)
  }
}

// --- Zstandard session logs -------------------------------------------------

function frameEnd(buffer, start) {
  if (start + 4 > buffer.length) return -1
  const magic = buffer.readUInt32LE(start)
  if (magic >= SKIP_MAGIC_MIN && magic <= SKIP_MAGIC_MAX) {
    if (start + 8 > buffer.length) return -1
    return start + 8 + buffer.readUInt32LE(start + 4)
  }
  if (magic !== ZSTD_MAGIC) return -1
  let p = start + 4
  if (p >= buffer.length) return -1
  const descriptor = buffer[p++]
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const hasChecksum = (descriptor >> 2) & 1
  const dictionaryFlag = descriptor & 3
  if (!singleSegment) p += 1
  p += [0, 1, 2, 4][dictionaryFlag]
  p += [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag]
  for (;;) {
    if (p + 3 > buffer.length) return -1
    const header = buffer[p] | (buffer[p + 1] << 8) | (buffer[p + 2] << 16)
    p += 3
    const last = header & 1
    const type = (header >> 1) & 3
    const size = header >>> 3
    p += type === 1 ? 1 : size
    if (p > buffer.length) return -1
    if (last) break
  }
  if (hasChecksum) p += 4
  return p <= buffer.length ? p : -1
}

function decompressFrames(buffer, maxFrames) {
  const chunks = []
  let p = 0
  let frames = 0
  while (p + 4 <= buffer.length) {
    if (maxFrames !== undefined && frames >= maxFrames) break
    const end = frameEnd(buffer, p)
    if (end <= p) break
    const magic = buffer.readUInt32LE(p)
    if (magic === ZSTD_MAGIC) {
      try {
        chunks.push(zlib.zstdDecompressSync(buffer.subarray(p, end)))
        frames += 1
      } catch {
        break
      }
    }
    p = end
  }
  return { buffer: Buffer.concat(chunks), frames }
}

function readLogText(file) {
  const buffer = fs.readFileSync(file)
  if (!file.endsWith('.zstd')) return buffer.toString('utf8')
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('this DSH runtime has no Zstandard support; cannot read compressed session logs')
  }
  return decompressFrames(buffer).buffer.toString('utf8')
}

function readSessionCwd(file) {
  try {
    const stat = fs.statSync(file)
    const length = Math.min(stat.size, 1 << 20)
    const fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(length)
    try {
      fs.readSync(fd, buffer, 0, length, 0)
    } finally {
      fs.closeSync(fd)
    }
    let text
    if (file.endsWith('.zstd')) {
      const { buffer: plain } = decompressFrames(buffer, 1)
      text = plain.toString('utf8')
    } else {
      text = buffer.toString('utf8')
    }
    const line = text.split('\n').find((value) => value.trim().length > 0)
    if (!line) return null
    const record = JSON.parse(line)
    return typeof record.cwd === 'string' ? record.cwd : null
  } catch {
    return null
  }
}

function sessionLogFile(dir) {
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  let best = null
  for (const name of names) {
    const match = SESSION_FILE_RE.exec(name)
    if (!match) continue
    const version = match[1] === undefined ? 0 : Number(match[1])
    const compressed = name.endsWith('.zstd')
    if (!best || version > best.version || (version === best.version && compressed && !best.compressed)) {
      best = { name, version, compressed }
    }
  }
  return best ? path.join(dir, best.name) : null
}

export function listStoredSessions(home = dshHome()) {
  const root = path.join(home, 'sessions')
  const sessions = []
  let projects
  try {
    projects = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return sessions
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    let entries
    try {
      entries = fs.readdirSync(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('session-')) continue
      const dir = path.join(projectDir, entry.name)
      const file = sessionLogFile(dir)
      if (!file) continue
      sessions.push({ id: entry.name, dir, file })
    }
  }
  return sessions
}

// --- workspace registry -----------------------------------------------------

export function readWorkspaceRegistry(home = dshHome()) {
  const file = path.join(home, 'storages', 'workspace.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function sessionIdVariants(id) {
  const raw = String(id).replace(/^session-/, '')
  return new Set([raw, 'session-' + raw])
}

export function registryWorkspaceForSession(registry, sessionId) {
  const workspaces = registry?.tables?.workspaces
  if (!workspaces || typeof workspaces !== 'object') return null
  const wanted = sessionIdVariants(sessionId)
  for (const workspace of Object.values(workspaces)) {
    if (!Array.isArray(workspace?.sessionIds)) continue
    if (workspace.sessionIds.some((id) => wanted.has(String(id).replace(/^session-/, '')) || wanted.has(String(id)))) {
      return workspace
    }
  }
  return null
}

export function resolveWorkspace({ home = dshHome(), workspace, callerId } = {}) {
  if (typeof workspace === 'string' && workspace.trim().length > 0) {
    return path.resolve(workspace.trim())
  }
  const registry = readWorkspaceRegistry(home)
  if (callerId) {
    const entry = registryWorkspaceForSession(registry, callerId)
    if (entry && typeof entry.path === 'string' && entry.path.length > 0) return path.resolve(entry.path)
  }
  return null
}

// --- session text extraction ------------------------------------------------

function collectStrings(value, out) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out)
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectStrings(value[key], out)
  }
}

function sessionBuckets(text) {
  const buckets = { user: [], call: [], assistant: [], result: [] }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const data = record?.data ?? {}
    if (record.type === 'user/message') {
      const out = []
      collectStrings(data.content, out)
      buckets.user.push(out.join('\n'))
    } else if (record.type === 'tool/call') {
      const out = [String(data.name ?? '')]
      if (typeof data.arguments === 'string') {
        try {
          collectStrings(JSON.parse(data.arguments), out)
        } catch {
          out.push(data.arguments)
        }
      } else {
        collectStrings(data.arguments, out)
      }
      buckets.call.push(out.join('\n'))
    } else if (record.type === 'assistant/message') {
      const out = []
      collectStrings(data.message?.content ?? data.content, out)
      buckets.assistant.push(out.join('\n'))
    } else if (record.type === 'tool/result') {
      const out = []
      collectStrings(data.message?.content ?? data, out)
      buckets.result.push(out.join('\n'))
    }
  }
  const lower = (value) => value.toLowerCase()
  return {
    strong: lower(buckets.user.join('\n\u0000\n') + '\n\u0000\n' + buckets.call.join('\n\u0000\n')),
    weak: lower(buckets.assistant.join('\n\u0000\n') + '\n\u0000\n' + buckets.result.join('\n\u0000\n')),
    rawStrong: buckets.user.concat(buckets.call).join('\n'),
  }
}

function sessionsForWorkspace({ home, workspace, callerId, includeCaller }) {
  const target = normalizePath(workspace)
  const registry = readWorkspaceRegistry(home)
  const callerVariants = callerId ? sessionIdVariants(callerId) : new Set()
  const selected = []
  for (const session of listStoredSessions(home)) {
    if (!includeCaller) {
      const raw = session.id.replace(/^session-/, '')
      if (callerId && (callerVariants.has(raw) || callerVariants.has(session.id))) continue
    }
    const cwd = readSessionCwd(session.file) || registryWorkspaceForSession(registry, session.id)?.path
    if (!cwd) continue
    if (normalizePath(cwd) !== target) continue
    selected.push({ ...session, cwd })
  }
  return { sessions: selected, registry }
}

// --- inventory --------------------------------------------------------------

function walkFiles(root, { scope, exclude, selfDir }) {
  const files = []
  const dirs = []
  const excluded = new Set(exclude.map((name) => String(name).toLowerCase()))
  const skipAbs = selfDir ? normalizePath(selfDir) : null
  let walkErrors = 0

  const walk = (dirAbs, relDir) => {
    let entries
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      walkErrors += 1
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const lower = entry.name.toLowerCase()
      if (excluded.has(lower)) continue
      const abs = path.join(dirAbs, entry.name)
      if (skipAbs && normalizePath(abs) === skipAbs) continue
      const rel = relDir ? relDir + '\\' + entry.name : entry.name
      if (entry.isDirectory()) {
        let stat
        try {
          stat = fs.statSync(abs)
        } catch {
          continue
        }
        const before = files.length
        const dirIndex = dirs.length
        dirs.push({ rel, name: entry.name, mtime: stat.mtimeMs, files: 0, size: 0 })
        walk(abs, rel)
        dirs[dirIndex].files = files.length - before
        dirs[dirIndex].size = 0
      } else if (entry.isFile()) {
        let stat
        try {
          stat = fs.statSync(abs)
        } catch {
          continue
        }
        files.push({ rel, base: entry.name, size: stat.size, mtime: stat.mtimeMs, dir: relDir })
      }
    }
  }

  walk(root, '')

  for (const file of files) {
    file.relLower = file.rel.toLowerCase()
    file.baseLower = file.base.toLowerCase()
    file.dirLower = file.dir ? file.dir.toLowerCase() : ''
    file.absLower = (root + '\\' + file.rel).toLowerCase()
  }
  for (const dir of dirs) {
    dir.relLower = dir.rel.toLowerCase()
    dir.nameLower = dir.name.toLowerCase()
  }

  const topDirs = dirs.filter((dir) => !dir.rel.includes('\\'))
  for (const dir of topDirs) {
    let size = 0
    for (const file of files) {
      if (file.dir === dir.rel || file.rel.startsWith(dir.rel + '\\')) size += file.size
    }
    dir.size = size
  }
  return { files, dirs: topDirs, walkErrors }
}

// --- matcher ----------------------------------------------------------------

function buildAutomaton(patterns) {
  const next = [new Map()]
  const fail = [0]
  const out = [[]]
  for (let index = 0; index < patterns.length; index++) {
    const text = patterns[index].text
    let node = 0
    for (const char of text) {
      let child = next[node].get(char)
      if (child === undefined) {
        child = next.length
        next.push(new Map())
        fail.push(0)
        out.push([])
        next[node].set(char, child)
      }
      node = child
    }
    out[node].push(index)
  }
  const queue = []
  for (const child of next[0].values()) queue.push(child)
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const node = queue[cursor]
    for (const [char, child] of next[node]) {
      let fallback = fail[node]
      while (fallback && !next[fallback].has(char)) fallback = fail[fallback]
      const target = next[fallback].get(char)
      fail[child] = target !== undefined && target !== child ? target : 0
      for (const pattern of out[fail[child]]) out[child].push(pattern)
      queue.push(child)
    }
  }
  return { next, fail, out }
}

function scanText(text, automaton, patterns, onHit) {
  if (!text) return
  let node = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    while (node && !automaton.next[node].has(char)) node = automaton.fail[node]
    const child = automaton.next[node].get(char)
    node = child === undefined ? 0 : child
    const hits = automaton.out[node]
    if (hits.length === 0) continue
    for (const patternIndex of hits) {
      const pattern = patterns[patternIndex]
      const start = index - pattern.text.length + 1
      if (start < 0) continue
      const previous = start > 0 ? text[start - 1] : ''
      const nextChar = text[index + 1] || ''
      if (previous && BOUNDARY_RE.test(previous)) continue
      if (nextChar && BOUNDARY_RE.test(nextChar)) continue
      onHit(pattern, start, index, text)
    }
  }
}

function globToRegExp(glob) {
  let out = ''
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]
    if (char === '*') {
      out += '[^\\\\]*'
    } else if (char === '?') {
      out += '[^\\\\]'
    } else if ('\\^$.|+()[]{}'.includes(char)) {
      out += '\\' + char
    } else {
      out += char
    }
  }
  return new RegExp('^' + out + '$', 'i')
}

function looksLikeGlob(token) {
  if (!/[*?]/.test(token) || token.length < 4) return false
  if (/^\*\.[A-Za-z0-9]{1,6}$/.test(token)) return false
  if (/^\*\*/.test(token)) return false
  if (/[=<>\[\]{}%!&+^~@#]/.test(token)) return false
  if (/\$/.test(token)) return false
  if (/^[\\/]/.test(token)) return false
  const hasExtension = /\.[A-Za-z0-9]{1,6}$/.test(token)
  const hasSeparator = /[\\/]/.test(token)
  return hasExtension || hasSeparator
}

function collectGlobPatterns(strongText, workspace) {
  const patterns = new Map()
  const workspaceLower = workspace.toLowerCase()
  for (const token of strongText.split(/[\s'"`<>|,;()[\]{}]+/)) {
    if (!looksLikeGlob(token)) continue
    if (patterns.has(token)) continue
    let normalized = token.replace(/\//g, '\\')
    let scope = 'rel'
    if (normalized.toLowerCase().startsWith(workspaceLower)) {
      normalized = normalized.slice(workspace.length).replace(/^\\+/, '')
    } else if (/^[A-Za-z]:/.test(normalized)) {
      continue
    } else if (!normalized.includes('\\')) {
      scope = 'root'
    }
    patterns.set(token, { raw: token, scope, regex: globToRegExp(normalized) })
  }
  return [...patterns.values()]
}

function isRootReference(text, start, workspaceName) {
  let index = start - 1
  const char = index >= 0 ? text[index] : ''
  if (char !== '\\' && char !== '/') return true
  // Preceded by a separator: accept only when the path component before it is
  // the workspace directory itself, or a variable that stands for it ($ws,
  // ${ws}, $workspace, $env:WS …).
  let cursor = index - 1
  while (cursor >= 0 && !/[\\/\s"'`<>|,;()]/.test(text[cursor])) cursor--
  const segment = text.slice(cursor + 1, index).toLowerCase()
  if (segment === workspaceName) return true
  return /^\$(\{[a-z_][a-z0-9_]*\}|env:[a-z_][a-z0-9_]*|[a-z_][a-z0-9_]*)$/.test(segment)
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function countDirMentions(texts, dirName, workspacePath) {
  const name = escapeRegExp(dirName.toLowerCase())
  // Relative references use Windows separators in commands; require a
  // backslash so prose like "ysm/touhou" does not count as a directory hit.
  const relative = new RegExp('(^|[\\s"\'`(=])' + name + '\\\\', 'g')
  const absolute = new RegExp(escapeRegExp((workspacePath + '\\' + dirName).toLowerCase()) + '[\\\\/]', 'g')
  let count = 0
  for (const text of texts) {
    count += (text.value.match(relative) || []).length
    count += (text.value.match(absolute) || []).length
  }
  return count
}

// --- audit ------------------------------------------------------------------

export function auditWorkspace({
  workspace,
  home = dshHome(),
  callerId = null,
  includeCaller = false,
  scope = 'root',
  exclude = [],
  limit = 200,
  selfDir = null,
} = {}) {
  const startedAt = Date.now()
  const root = typeof workspace === 'string' && workspace.length > 0 ? path.resolve(workspace) : resolveWorkspace({ home, callerId })
  if (!root) throw new Error('cannot determine the workspace; pass a workspace path')
  if (!fs.existsSync(root)) throw new Error(`workspace does not exist: ${root}`)

  const { sessions } = sessionsForWorkspace({ home, workspace: root, callerId, includeCaller })
  const texts = []
  for (const session of sessions) {
    try {
      texts.push({ id: session.id, ...sessionBuckets(readLogText(session.file)) })
    } catch {
      // A log that cannot be read may have used anything; note it and continue.
      texts.push({ id: session.id, unreadable: true, strong: '', weak: '', rawStrong: '' })
    }
  }

  const excluded = DEFAULT_EXCLUDE.concat(exclude.filter((value) => typeof value === 'string'))
  const { files, dirs, walkErrors } = walkFiles(root, { scope, exclude: excluded, selfDir })
  if (files.length === 0) {
    return {
      workspace: root,
      sessions: sessions.map((session) => session.id),
      files: [],
      dirs,
      totals: { files: 0, used: 0, listed: 0, none: 0 },
      root: { total: 0, used: 0, unused: 0, unusedBytes: 0 },
      walkErrors,
      elapsedMs: Date.now() - startedAt,
    }
  }

  const usage = new Map()
  for (const file of files) {
    usage.set(file.rel, { path: 0, glob: 0, mentions: 0, listMentions: 0, sessions: new Set(), samples: [] })
  }

  // Automaton over unique basenames, mapped back to every file sharing that name.
  const byBase = new Map()
  for (const file of files) {
    if (!byBase.has(file.baseLower)) byBase.set(file.baseLower, [])
    byBase.get(file.baseLower).push(file)
  }
  const patterns = [...byBase.keys()].map((baseLower) => ({ text: baseLower, files: byBase.get(baseLower) }))
  const automaton = buildAutomaton(patterns)

  const workspaceName = path.basename(root).toLowerCase()
  const recordHit = (file, kind, sessionId, ctx) => {
    const entry = usage.get(file.rel)
    if (kind === 'path') entry.path += 1
    else if (kind === 'glob') entry.glob += 1
    else if (kind === 'list') entry.listMentions += 1
    else entry.mentions += 1
    entry.sessions.add(sessionId)
    if (kind !== 'list' && entry.samples.length < 2) entry.samples.push(ctx)
  }

  const checkFileHit = (file, start, end, text) => {
    if (!file.dirLower) return isRootReference(text, start, workspaceName)
    const windowStart = Math.max(0, start - 320)
    const window = text.slice(windowStart, end + 40).replace(/\//g, '\\')
    const index = window.lastIndexOf(file.baseLower)
    return index > 0 && window.slice(0, index).includes(file.dirLower)
  }

  const strongTexts = []
  const weakTexts = []
  for (const text of texts) {
    if (text.unreadable) continue
    if (text.strong) strongTexts.push({ id: text.id, value: text.strong, raw: text.rawStrong })
    if (text.weak) weakTexts.push({ id: text.id, value: text.weak })
  }

  for (const text of strongTexts) {
    scanText(text.value, automaton, patterns, (pattern, start, end) => {
      for (const file of pattern.files) {
        if (checkFileHit(file, start, end, text.value)) recordHit(file, 'path', text.id, text.value.slice(Math.max(0, start - 80), end + 20).replace(/\s+/g, ' '))
      }
    })
  }
  for (const text of weakTexts) {
    scanText(text.value, automaton, patterns, (pattern, start, end) => {
      for (const file of pattern.files) {
        if (checkFileHit(file, start, end, text.value)) recordHit(file, 'list', text.id, '')
      }
    })
  }

  // Glob patterns from strong evidence (tool commands and user messages).
  const globPatterns = []
  for (const text of strongTexts) {
    for (const pattern of collectGlobPatterns(text.raw, root)) globPatterns.push({ ...pattern, session: text.id })
  }
  for (const pattern of globPatterns) {
    for (const file of files) {
      const target = pattern.scope === 'root' ? (!file.dir ? file.baseLower : null) : file.relLower
      if (target === null || !pattern.regex.test(target)) continue
      recordHit(file, 'glob', pattern.session, pattern.raw)
    }
  }

  const results = files.map((file) => {
    const entry = usage.get(file.rel)
    const status = entry.path > 0 || entry.glob > 0 ? 'used' : entry.listMentions > 0 ? 'listed' : 'none'
    return {
      rel: file.rel,
      size: file.size,
      mtime: file.mtime,
      dir: file.dir,
      status,
      pathHits: entry.path,
      globHits: entry.glob,
      mentions: entry.mentions,
      listMentions: entry.listMentions,
      sessions: [...entry.sessions],
      samples: entry.samples,
    }
  })

  const totals = { files: results.length, used: 0, listed: 0, none: 0 }
  for (const result of results) totals[result.status] += 1

  const rootFiles = results.filter((result) => !result.dir)
  const rootUnused = rootFiles.filter((result) => result.status !== 'used')

  const dirSummaries = dirs.map((dir) => {
    const inside = results.filter((result) => result.rel.startsWith(dir.rel + '\\'))
    const used = inside.filter((result) => result.status === 'used').length
    return {
      rel: dir.rel,
      name: dir.name,
      files: inside.length,
      size: inside.reduce((sum, result) => sum + result.size, 0),
      used,
      listed: inside.filter((result) => result.status === 'listed').length,
      mentions: countDirMentions(strongTexts, dir.name, root),
      mtime: dir.mtime,
    }
  })

  return {
    workspace: root,
    home,
    sessions: sessions.map((session) => session.id),
    callerExcluded: !includeCaller && Boolean(callerId),
    files: results,
    dirs: dirSummaries,
    totals,
    root: {
      total: rootFiles.length,
      used: rootFiles.length - rootUnused.length,
      unused: rootUnused.length,
      unusedBytes: rootUnused.reduce((sum, result) => sum + result.size, 0),
    },
    walkErrors,
    elapsedMs: Date.now() - startedAt,
  }
}
