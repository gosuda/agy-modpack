import * as v from '../../vendor/valibot/index.mjs'
import * as path from 'node:path'

export type HookToolCall = {
  readonly id?: string
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

const EDIT_TOOLS_SET: ReadonlySet<string> = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
])

const READ_TOOLS_SET: ReadonlySet<string> = new Set(['read_file', 'view_file'])

export function isEditTool(name: string): boolean {
  return EDIT_TOOLS_SET.has(name.toLowerCase())
}

export function isReadTool(name: string): boolean {
  return READ_TOOLS_SET.has(name.toLowerCase())
}

export function isPlanExitTool(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'exit_plan_mode' || lower === 'exitplanmode'
}

/**
 * Returns lowercased Antigravity tool name plus omp canonical aliases so rule scopes like
 * `tool:edit(*.ts)`, `tool:write(*.go)`, `tool:bash`, `tool:read`, and native `tool:edit_file`
 * all match uniformly.
 */
export function canonicalToolAliases(name: string): readonly string[] {
  const lower = name.trim().toLowerCase()
  switch (lower) {
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return [lower, 'edit']
    case 'write_file':
    case 'write_to_file':
      return [lower, 'write']
    case 'run_command':
      return [lower, 'bash']
    case 'read_file':
    case 'view_file':
      return [lower, 'read']
    case 'grep_search':
      return [lower, 'grep']
    case 'find_by_name':
    case 'list_dir':
      return [lower, 'glob']
    default:
      return [lower]
  }
}

export function extractTargetPath(args: Readonly<Record<string, unknown>>): string | null {
  for (const key of ['Path', 'TargetFile', 'AbsolutePath', 'path', 'file_path']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

export function extractToolPaths(args: Readonly<Record<string, unknown>>): readonly string[] {
  const paths: string[] = []
  for (const [key, value] of Object.entries(args)) {
    const lower = key.toLowerCase()
    if (typeof value === 'string' && (lower === 'path' || lower.endsWith('path') || lower === 'targetfile' || lower === 'absolutepath')) {
      if (value.trim() !== '') paths.push(value)
    } else if (Array.isArray(value) && lower.endsWith('paths')) {
      for (const item of value) if (typeof item === 'string' && item.trim() !== '') paths.push(item)
    }
  }
  return paths
}

const EditPair = v.object({ Target: v.string(), Replacement: v.string() })
const ChunkPair = v.object({ TargetContent: v.string(), ReplacementContent: v.string(), AllowMultiple: v.optional(v.boolean()) })

const oldNew = (oldText: string, newText: string): string => `--- old ---\n${oldText}\n--- new ---\n${newText}`

export type EditChange = { readonly file: string; readonly text: string; readonly isWhole: boolean }

export function extractEditChange(call: HookToolCall): EditChange | null {
  const name = call.name.toLowerCase()
  const file = extractTargetPath(call.args)
  if (file === null) return null

  if (name === 'write_file') {
    const content = call.args['Content']
    return typeof content === 'string' && content !== '' ? { file, text: content, isWhole: true } : null
  }
  if (name === 'write_to_file') {
    const content = call.args['CodeContent']
    return typeof content === 'string' && content !== '' ? { file, text: content, isWhole: true } : null
  }
  if (name === 'edit_file') {
    const target = call.args['Target']
    const replacement = call.args['Replacement']
    if (typeof target === 'string' && typeof replacement === 'string') {
      return { file, text: oldNew(target, replacement), isWhole: false }
    }
    const edits = v.safeParse(v.array(EditPair), call.args['Edits'])
    if (edits.success && edits.output.length > 0) {
      return { file, text: edits.output.map((edit) => oldNew(edit.Target, edit.Replacement)).join('\n'), isWhole: false }
    }
    return null
  }
  if (name === 'replace_file_content') {
    const target = call.args['TargetContent']
    const replacement = call.args['ReplacementContent']
    if (typeof target === 'string' && typeof replacement === 'string') {
      return { file, text: oldNew(target, replacement), isWhole: false }
    }
    return null
  }
  if (name === 'multi_replace_file_content') {
    const chunks = v.safeParse(v.array(ChunkPair), call.args['ReplacementChunks'])
    if (chunks.success && chunks.output.length > 0) {
      return { file, text: chunks.output.map((chunk) => oldNew(chunk.TargetContent, chunk.ReplacementContent)).join('\n'), isWhole: false }
    }
    return null
  }
  return null
}

export type FileAfter = { readonly kind: 'known'; readonly content: string } | { readonly kind: 'unknown'; readonly reason: string }

function applyReplacement(current: string, target: string, replacement: string, replaceAll: boolean): FileAfter {
  if (target === '') {
    return current.trim() === '' ? { kind: 'known', content: replacement } : { kind: 'unknown', reason: 'its target is empty and the file is not' }
  }
  if (target === replacement) return { kind: 'unknown', reason: 'target and replacement are the same' }
  const parts = current.split(target)
  if (parts.length === 1) return { kind: 'unknown', reason: 'target text is not in the file as written' }
  if (!replaceAll && parts.length > 2) return { kind: 'unknown', reason: 'target text occurs in the file more than once' }
  return { kind: 'known', content: parts.join(replacement) }
}

export function computeAfterEdit(current: string | null, call: HookToolCall): FileAfter {
  const name = call.name.toLowerCase()
  if (name === 'write_file') {
    const content = call.args['Content']
    if (typeof content !== 'string') return { kind: 'unknown', reason: 'write_file Content is not text' }
    if (call.args['Append'] === true && current !== null) return { kind: 'known', content: current + content }
    return { kind: 'known', content }
  }
  if (name === 'write_to_file') {
    const content = call.args['CodeContent']
    return typeof content === 'string' ? { kind: 'known', content } : { kind: 'unknown', reason: 'write_to_file CodeContent is not text' }
  }
  if (current === null) return { kind: 'unknown', reason: 'the file could not be read' }

  if (name === 'edit_file') {
    const target = call.args['Target']
    const replacement = call.args['Replacement']
    if (typeof target === 'string' && typeof replacement === 'string') {
      // Antigravity edit_file replaces every occurrence of Target.
      return applyReplacement(current, target, replacement, true)
    }
    const edits = v.safeParse(v.array(EditPair), call.args['Edits'])
    if (!edits.success || edits.output.length === 0) return { kind: 'unknown', reason: 'edit_file arguments are not valid' }
    let text = current
    for (const edit of edits.output) {
      const next = applyReplacement(text, edit.Target, edit.Replacement, true)
      if (next.kind === 'unknown') return next
      text = next.content
    }
    return { kind: 'known', content: text }
  }
  if (name === 'replace_file_content') {
    const target = call.args['TargetContent']
    const replacement = call.args['ReplacementContent']
    if (typeof target !== 'string' || typeof replacement !== 'string') return { kind: 'unknown', reason: 'replace_file_content arguments are not valid' }
    return applyReplacement(current, target, replacement, call.args['AllowMultiple'] === true)
  }
  if (name === 'multi_replace_file_content') {
    const chunks = v.safeParse(v.array(ChunkPair), call.args['ReplacementChunks'])
    if (!chunks.success || chunks.output.length === 0) return { kind: 'unknown', reason: 'multi_replace_file_content chunks are not valid' }
    let text = current
    for (const chunk of chunks.output) {
      const next = applyReplacement(text, chunk.TargetContent, chunk.ReplacementContent, chunk.AllowMultiple === true)
      if (next.kind === 'unknown') return next
      text = next.content
    }
    return { kind: 'known', content: text }
  }
  return { kind: 'unknown', reason: `unsupported edit tool ${call.name}` }
}

/** Text inspected by pattern stream rules for a tool call. */
export function extractToolText(call: HookToolCall): string {
  const name = call.name.toLowerCase()
  if (name === 'run_command') {
    const cmd = call.args['CommandLine']
    if (typeof cmd === 'string') return cmd
  }
  if (name === 'write_file' && typeof call.args['Content'] === 'string') return call.args['Content']
  if (name === 'write_to_file' && typeof call.args['CodeContent'] === 'string') return call.args['CodeContent']
  if (name === 'edit_file') {
    if (typeof call.args['Replacement'] === 'string') return call.args['Replacement']
    const edits = v.safeParse(v.array(EditPair), call.args['Edits'])
    if (edits.success) return edits.output.map((edit) => edit.Replacement).join('\n')
  }
  if (name === 'replace_file_content' && typeof call.args['ReplacementContent'] === 'string') return call.args['ReplacementContent']
  if (name === 'multi_replace_file_content') {
    const chunks = v.safeParse(v.array(ChunkPair), call.args['ReplacementChunks'])
    if (chunks.success) return chunks.output.map((chunk) => chunk.ReplacementContent).join('\n')
  }
  return JSON.stringify(call.args)
}

const LABEL_FIELDS: ReadonlyMap<string, string> = new Map([
  ['run_command', 'toolSummary'],
  ['invoke_subagent', 'Role'],
  ['schedule', 'Prompt'],
])

/** Strips human-facing summary labels so loop_guard counts structurally identical retries together. */
export function stripToolLabel(name: string, args: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const label = LABEL_FIELDS.get(name.toLowerCase())
  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (key !== label && key !== 'description') filtered[key] = value
  }
  return filtered
}

export function extractPlanText(call: HookToolCall): string | null {
  for (const key of ['plan', 'Plan']) {
    const value = call.args[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/** Skips Antigravity internal bookkeeping paths (artifact dir, .system_generated). */
export function isBookkeepingPath(filePath: string, artifactDir: string | undefined): boolean {
  const normalized = path.posix.normalize(filePath.replaceAll('\\', '/'))
  if (normalized.includes('/.system_generated/')) return true
  if (artifactDir === undefined || artifactDir.trim() === '') return false
  const art = path.posix.normalize(artifactDir.replaceAll('\\', '/')).replace(/\/+$/, '')
  return normalized === art || normalized.startsWith(art + '/')
}
