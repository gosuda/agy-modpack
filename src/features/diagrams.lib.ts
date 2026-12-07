import type { ConfigPath } from '../core/config'

export type DrawnEngine = 'd2' | 'nomnoml'

export type Fence = {
  readonly language: string
  readonly start: number
  readonly end: number
  readonly prefix: string
  readonly source: string
  readonly isClosed: boolean
  readonly isTopLevel: boolean
}

const OPENING = /^([ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/
const CLOSING = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/

export function scanFences(text: string): readonly Fence[] {
  const fences: Fence[] = []
  const lines = splitLines(text)
  let index = 0
  while (index < lines.length) {
    const opening = lines[index]
    const found = opening === undefined ? null : OPENING.exec(opening.body)
    const prefix = found?.[1]
    const marks = found?.[2]
    const info = found?.[3]
    if (opening === undefined || prefix === undefined || marks === undefined || info === undefined || (marks.startsWith('`') && info.includes('`'))) {
      index += 1
      continue
    }
    const isTopLevel = /^ {0,3}$/.test(prefix)
    const body: string[] = []
    let close = index + 1
    let isClosed = false
    for (; close < lines.length; close += 1) {
      const line = lines[close]
      if (line === undefined || !continues(line.body, prefix, isTopLevel)) break
      const closing = CLOSING.exec(line.body)?.[1]
      if (closing !== undefined && closing[0] === marks[0] && closing.length >= marks.length) {
        isClosed = true
        break
      }
      body.push(isTopLevel ? line.body.replace(new RegExp('^ {0,' + prefix.length + '}'), '') : line.body)
    }
    const last = isClosed ? lines[close] : lines[close - 1]
    fences.push({
      language: (info.trim().split(/\s+/)[0] ?? '').toLowerCase(),
      start: opening.start,
      end: last === undefined ? text.length : last.end,
      prefix,
      source: body.join('\n'),
      isClosed,
      isTopLevel,
    })
    index = isClosed ? close + 1 : close
  }
  return fences
}

function continues(line: string, prefix: string, isTopLevel: boolean): boolean {
  if (isTopLevel) return true
  if (prefix.includes('>')) return /^[ \t]*>/.test(line)
  return line.trim() === '' || line.length - line.trimStart().length >= prefix.length
}

type Line = { readonly start: number; readonly end: number; readonly body: string }

function splitLines(text: string): readonly Line[] {
  const lines: Line[] = []
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline < 0 ? text.length : newline + 1
    lines.push({ start, end, body: text.slice(start, newline < 0 ? text.length : newline).replace(/\r$/, '') })
    start = end
  }
  return lines
}

export function countMermaid(text: string): number {
  return scanFences(text).filter((fence) => fence.language === 'mermaid').length
}

export function addsMermaid(before: string, after: string): boolean {
  return countMermaid(after) > countMermaid(before)
}

export const READ_KEPT = 262_144

export function extractMermaidRead(filePath: string, content: string): string {
  const normalized = content.replaceAll('\r\n', '\n')
  if (isMermaidFile(filePath)) return normalized
  if (!isMarkdownFile(filePath)) return ''
  return scanFences(normalized)
    .filter((fence) => fence.language === 'mermaid')
    .map((fence) => fence.source)
    .join('\0')
}

export function keepRead(kept: string, source: string): { readonly text: string; readonly isCut: boolean } {
  if (source === '') return { text: kept, isCut: false }
  const joined = kept === '' ? source : kept + '\0' + source
  return joined.length > READ_KEPT ? { text: joined.slice(joined.length - READ_KEPT), isCut: true } : { text: joined, isCut: false }
}

export function hasUnquotedMermaid(answer: string, read: string): boolean {
  return scanFences(answer).some((fence) => {
    const body = fence.source.trim()
    return fence.language === 'mermaid' && (body === '' || !read.includes(body))
  })
}

export function closedD2Fences(answer: string): readonly string[] {
  return scanFences(answer)
    .filter((fence) => fence.isClosed && fence.isTopLevel && fence.language === 'd2' && fence.source.trim() !== '')
    .map((fence) => fence.source)
}

export function drawnEngine(language: string): DrawnEngine | null {
  return language === 'd2' || language === 'nomnoml' ? language : null
}

export function isMermaidFile(filePath: string): boolean {
  return /\.(?:mmd|mermaid)$/i.test(filePath)
}

export function isMarkdownFile(filePath: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(filePath)
}

export function absolute(filePath: string, cwd: string): string {
  return filePath.startsWith('/') ? filePath : cwd.replace(/\/+$/, '') + '/' + filePath
}

export function exemptRoot(entry: ConfigPath, home: string | undefined, cwd: string): string | null {
  switch (entry.root) {
    case 'absolute':
      return '/' + entry.path
    case 'home':
      return home === undefined || !home.startsWith('/') ? null : home.replace(/\/+$/, '') + '/' + entry.path
    case 'project':
      return cwd.replace(/\/+$/, '') + '/' + entry.path
    default: {
      const unknown: never = entry.root
      return unknown
    }
  }
}

export function lexicalJoin(base: string, tail: readonly string[]): string {
  const segments = base.split('/').filter((segment) => segment !== '')
  for (const segment of tail) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') segments.pop()
    else segments.push(segment)
  }
  return '/' + segments.join('/')
}

export function isInside(filePath: string, root: string): boolean {
  const base = root.replace(/\/+$/, '')
  return filePath === base || base === '' || filePath.startsWith(base + '/')
}

export function isWide(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f64f) ||
      (code >= 0x1f900 && code <= 0x1f9ff) ||
      (code >= 0x20000 && code <= 0x3fffd))
  )
}

export function cells(line: string): number {
  let count = 0
  for (const char of line) count += isWide(char) ? 2 : 1
  return count
}

const isFill = (char: string | undefined): boolean => char === ' ' || char === '─'
function isFrame(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (code >= 0x2500 && code <= 0x257f) || code === 0x25b2 || code === 0x25b6 || code === 0x25bc || code === 0x25c0
}
const isLabel = (char: string | undefined): boolean => char !== undefined && char !== ' ' && !isFrame(char)

export function alignWide(text: string): string {
  return text.split('\n').map(alignRow).join('\n')
}

function alignRow(row: string): string {
  const chars = [...row]
  if (!chars.some((char) => isWide(char))) return row
  const gone = new Set<number>()
  let at = 0
  while (at < chars.length) {
    if (!isLabel(chars[at])) {
      at += 1
      continue
    }
    let end = at + 1
    while (isLabel(chars[end]) || (chars[end] === ' ' && isLabel(chars[end + 1]))) end += 1
    const wide = chars.slice(at, end).filter((char) => isWide(char)).length
    if (wide > 0) {
      const before: number[] = []
      let left = at - 1
      for (; left >= 0 && isFill(chars[left]) && !gone.has(left); left -= 1) before.push(left)
      while (gone.has(left)) left -= 1
      if (isLabel(chars[left])) before.pop()
      const after: number[] = []
      let right = end
      for (; isFill(chars[right]); right += 1) after.push(right)
      if (isLabel(chars[right])) after.pop()
      const beyond: number[] = []
      for (; right < chars.length && !isLabel(chars[right]); right += 1) if (isFill(chars[right])) beyond.push(right)
      if (beyond.at(-1) === right - 1 && isLabel(chars[right])) beyond.pop()
      const fromAfter = Math.min(wide - Math.min(Math.floor(wide / 2), before.length), after.length)
      const fromBefore = Math.min(wide - fromAfter, before.length)
      for (const index of [...before.slice(0, fromBefore), ...after.slice(0, fromAfter), ...beyond.slice(0, wide - fromBefore - fromAfter)]) gone.add(index)
    }
    at = end
  }
  return chars.filter((_, index) => !gone.has(index)).join('')
}

export function textWidth(text: string): number {
  return Math.max(0, ...text.split('\n').map(cells))
}

export const NARROW_COLUMNS = 76

export const NARROW: string =
  'Keep each diagram narrow. It fits best under 76 columns when drawn as D2 text. Lay it out top to bottom with at most three shapes side by side, keep each label line to about 20 characters, and put details in the prose around the diagram, not in its shapes and edges.'

export function steerText(engine: DrawnEngine, policy: 'block' | 'steer', isCheckOn: boolean): string {
  const refused = policy === 'block' ? ', and outside exempt paths, a file write that adds a Mermaid diagram or writes a .mmd or .mermaid file is refused' : ''
  return [
    '## Diagrams',
    '',
    'To show a diagram, write it in a fenced code block:',
    '- `d2` for architecture, flows, sequence and state diagrams, and anything grouped in containers.',
    '- `nomnoml` for UML class diagrams and small graphs.',
    `Use \`${engine}\` when either fits. Draw every new diagram this way, never in Mermaid${refused}.`,
    'When the user asks you to read, quote or edit an existing Mermaid file, do it: quoting a Mermaid source read in the same turn will not request a redraw.',
    '',
    'Make each diagram easy to read: group related nodes in containers, label each edge with what it carries, and keep to about 20 nodes. Split a bigger picture into several diagrams.',
    NARROW,
    '- D2: `direction: down`, `a -> b: label`, a container as `name: { ... }`, a sequence diagram as `shape: sequence-diagram`.',
    '- nomnoml: `#direction: down`, `[a] -> [b]`, a class as `[Name|field: Type|method()]`, a nested diagram as `[api|[cache] -> [store]]`.',
    ...(isCheckOn
      ? ['', 'Before showing or writing a diagram, run `check_diagram` on its source and fix every error it reports. For D2 it also gives the text drawing width: when it says too wide, narrow the diagram and check again.']
      : []),
  ].join('\n')
}
