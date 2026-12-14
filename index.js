import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditWorkspace, dshHome, formatBytes, formatDate } from './lib/audit.js'

const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))

const name = 'workspace-audit'
const inject = ['tools']

function callingSessionId(ctx) {
  try {
    const agents = ctx.get('agents')
    if (!agents || typeof agents.currentInitiator !== 'function') return null
    const agent = agents.currentInitiator()
    const id = agent && typeof agent.id === 'string' ? agent.id : null
    return id && id.length > 0 ? id : null
  } catch {
    return null
  }
}

function plural(count, word) {
  return count + ' ' + word + (count === 1 ? '' : 's')
}

function formatRow(file, indent = '  ') {
  const marker = file.status === 'listed' ? '  [listed only]' : ''
  return indent + formatDate(file.mtime) + '  ' + formatBytes(file.size).padStart(8) + '  ' + file.rel + marker
}

function formatAudit(result, { scope = 'root', limit = 60 } = {}) {
  const lines = []
  const header = result.callerExcluded
    ? plural(result.sessions.length, 'session') + ' read (calling session excluded)'
    : plural(result.sessions.length, 'session') + ' read'
  lines.push('WORKSPACE  ' + result.workspace)
  lines.push('EVIDENCE   ' + header + ' · ' + plural(result.totals.files, 'file') + ' scanned · ' + result.elapsedMs + ' ms')
  if (result.walkErrors > 0) lines.push('NOTE       ' + result.walkErrors + ' director' + (result.walkErrors === 1 ? 'y' : 'ies') + ' could not be listed')
  lines.push('')

  const unusedOverall = result.totals.listed + result.totals.none
  const unusedBytes = result.files.filter((file) => file.status !== 'used').reduce((sum, file) => sum + file.size, 0)
  lines.push('TOTAL      ' + result.totals.files + ' files: ' + result.totals.used + ' referenced, ' + unusedOverall + ' without usage evidence (' + formatBytes(unusedBytes) + ')')
  lines.push('ROOT       ' + result.root.total + ' files: ' + result.root.used + ' referenced, ' + result.root.unused + ' unused (' + formatBytes(result.root.unusedBytes) + ')')
  lines.push('')

  const rootUnused = result.files
    .filter((file) => !file.dir && file.status !== 'used')
    .sort((left, right) => right.mtime - left.mtime)

  if (rootUnused.length === 0) {
    lines.push('Every root-level file appears in at least one conversation.')
  } else {
    lines.push('UNUSED ROOT FILES (' + rootUnused.length + ')')
    for (const file of rootUnused.slice(0, limit)) lines.push(formatRow(file))
    if (rootUnused.length > limit) lines.push('  … and ' + (rootUnused.length - limit) + ' more (raise limit or use scope=all)')
    lines.push('')
  }

  const untouchedDirs = result.dirs
    .filter((dir) => dir.files > 0 && dir.used === 0 && dir.mentions === 0)
    .sort((left, right) => right.size - left.size)
  if (untouchedDirs.length > 0) {
    lines.push('UNREFERENCED DIRECTORIES (no file used, no directory path in any call)')
    for (const dir of untouchedDirs) {
      lines.push('  ' + dir.rel + '  ·  ' + plural(dir.files, 'file') + '  ·  ' + formatBytes(dir.size))
    }
    lines.push('')
  }

  if (scope === 'all') {
    const unused = result.files
      .filter((file) => file.status !== 'used')
      .sort((left, right) => right.size - left.size)
    lines.push('LARGEST UNREFERENCED FILES (workspace-wide)')
    for (const file of unused.slice(0, limit)) lines.push(formatRow(file))
    if (unused.length > limit) lines.push('  … ' + (unused.length - limit) + ' more')
    lines.push('')
  }

  lines.push('METHOD     A file is "referenced" when its path or a matching glob appears in a user message or tool-call argument of a stored conversation for this workspace. Files seen only in tool output (listings, greps) are marked [listed only] and count as unused. Directory-level references are tracked separately.')
  return lines.join('\n')
}

function normalizeLookup(workspace, value) {
  const trimmed = String(value).trim()
  if (path.isAbsolute(trimmed)) {
    const relative = path.relative(workspace, trimmed)
    if (!relative.startsWith('..')) return relative
    return trimmed
  }
  return trimmed.replace(/^[.][\\/]/, '')
}

function formatUsage(result, paths) {
  const lines = []
  lines.push('WORKSPACE  ' + result.workspace)
  lines.push('EVIDENCE   ' + (result.callerExcluded ? 'calling session excluded' : 'all sessions') + ' · ' + plural(result.sessions.length, 'session') + ' read')
  lines.push('')
  for (const original of paths) {
    const wanted = normalizeLookup(result.workspace, original)
    const file = result.files.find((candidate) => candidate.rel.toLowerCase() === wanted.toLowerCase())
    if (!file) {
      lines.push(original + '  →  NOT FOUND in the workspace')
      continue
    }
    const verdict = file.status === 'used'
      ? 'REFERENCED'
      : file.status === 'listed'
        ? 'LISTED ONLY (no usage evidence)'
        : 'NO USAGE EVIDENCE'
    lines.push(file.rel + '  →  ' + verdict)
    lines.push('  path hits ' + file.pathHits + ' · glob hits ' + file.globHits + ' · listing mentions ' + file.listMentions + ' · size ' + formatBytes(file.size))
    if (file.sessions.length > 0) lines.push('  sessions: ' + file.sessions.slice(0, 6).join(', '))
    for (const sample of file.samples.slice(0, 2)) lines.push('  e.g. ' + sample.slice(0, 180))
    lines.push('')
  }
  return lines.join('\n').trim()
}

function agentWorkspace(agent) {
  const candidates = [agent?.session?.header?.cwd, agent?.session?.cwd, agent?.cwd]
  for (const value of candidates) {
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function parseCommandInput(rawInput) {
  const flags = {}
  const rest = []
  for (const token of String(rawInput ?? '').trim().split(/\s+/)) {
    if (!token) continue
    if (token === '--all' || token === '-a') flags.all = true
    else if (/^--limit=\d+$/.test(token)) flags.limit = Math.max(10, Math.min(500, Number(token.slice(8))))
    else rest.push(token)
  }
  return { flags, path: rest.join(' ') }
}

function commandHandler(ctx) {
  return async function handler(invocation) {
    const callerId = invocation?.agent?.id ?? null
    const workspace = agentWorkspace(invocation?.agent)
    const { flags, path: target } = parseCommandInput(invocation?.rawInput)
    const limit = flags.limit ?? 20
    try {
      if (target) {
        const result = auditWorkspace({
          workspace,
          home: dshHome(),
          callerId,
          includeCaller: false,
          scope: 'all',
          limit: 10,
          selfDir: PACKAGE_DIR,
        })
        return { kind: 'success', text: formatUsage(result, [target]) }
      }
      const result = auditWorkspace({
        workspace,
        home: dshHome(),
        callerId,
        includeCaller: false,
        scope: flags.all ? 'all' : 'root',
        limit,
        selfDir: PACKAGE_DIR,
      })
      return { kind: 'success', text: formatAudit(result, { scope: flags.all ? 'all' : 'root', limit }) }
    } catch (error) {
      return { kind: 'error', text: 'workspace audit failed: ' + (error instanceof Error ? error.message : String(error)) }
    }
  }
}

function apply(ctx) {
  ctx.inject(['commands'], (sub) => {
    sub.effect(() => sub.commands.register({
      name: 'unused',
      description: 'Audit this workspace: list files no stored conversation has used (/unused [--all] [--limit=20] [path])',
      input: { hint: '--all | --limit=25 | <workspace path>' },
      handler: commandHandler(ctx),
    }), 'workspace-audit /unused command')
  })

  ctx.tools.register({
    name: 'workspace_unused_files',
    description:
      'Report files in this workspace that no stored conversation has ever used. Evidence is read from DSH session logs: a file counts as used when its path or a matching glob appears in a user message or tool-call argument. Files that only appear in tool output are marked "listed only" and still count as unused. The calling session is excluded so this query does not vouch for its own subjects. Read-only: nothing is moved or deleted.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: {
          type: 'string',
          description: 'Absolute path of the workspace to audit. Defaults to the workspace of the session that called this tool.',
        },
        scope: {
          type: 'string',
          enum: ['root', 'all'],
          description: 'root (default) reports top-level files plus directories nothing has referenced; all additionally lists the largest unreferenced files anywhere in the workspace.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum rows to print per list. Default 60, range 10–500.',
        },
        exclude: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra directory or file names to skip anywhere in the tree (for example ["vendor", "dist"]).',
        },
        include_caller: {
          type: 'boolean',
          description: 'Count the calling session itself as evidence. Default false, which prevents the audit query from marking files as used just because it named them.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value) }]
      },
    },
    async execute(args) {
      const callerId = callingSessionId(ctx)
      const scope = args?.scope === 'all' ? 'all' : 'root'
      const limit = Math.max(10, Math.min(500, Number.isInteger(args?.limit) ? args.limit : 60))
      const result = auditWorkspace({
        workspace: typeof args?.workspace === 'string' ? args.workspace : undefined,
        home: dshHome(),
        callerId,
        includeCaller: args?.include_caller === true,
        scope,
        exclude: Array.isArray(args?.exclude) ? args.exclude : [],
        limit,
        selfDir: PACKAGE_DIR,
      })
      return formatAudit(result, { scope, limit })
    },
  })

  ctx.tools.register({
    name: 'workspace_file_usage',
    description:
      'Check whether specific workspace files were ever used by a stored conversation and show the evidence: path/glob hit counts, session ids, and a short excerpt. Use it to confirm a candidate before deleting anything.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['paths'],
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Workspace-relative or absolute file paths to check (1–10).',
        },
        workspace: {
          type: 'string',
          description: 'Absolute path of the workspace. Defaults to the workspace of the session that called this tool.',
        },
        include_caller: {
          type: 'boolean',
          description: 'Count the calling session itself as evidence. Default false.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value) }]
      },
    },
    async execute(args) {
      const paths = Array.isArray(args?.paths) ? args.paths.filter((value) => typeof value === 'string' && value.trim().length > 0) : []
      if (paths.length === 0) throw new TypeError('"paths" must contain at least one workspace path')
      if (paths.length > 10) throw new TypeError('"paths" accepts at most 10 paths per call')
      const result = auditWorkspace({
        workspace: typeof args?.workspace === 'string' ? args.workspace : undefined,
        home: dshHome(),
        callerId: callingSessionId(ctx),
        includeCaller: args?.include_caller === true,
        scope: 'all',
        limit: 10,
        selfDir: PACKAGE_DIR,
      })
      return formatUsage(result, paths)
    },
  })
}

export { apply, inject, name }
