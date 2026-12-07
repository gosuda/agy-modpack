import type { ConfigPath, ModpackConfig } from './config'
import type { FeatureId } from './features'
import type { FsEntry, FsHost, FsStat } from './host'
import type { EnvSource } from './key-variable'
import { oneLine, type Receipts } from './receipts'
import { parseRule, type Rule } from './rules.lib'

export type RuleHost = {
  readonly fs: Pick<FsHost, 'list' | 'read' | 'stat'>
  readonly env: EnvSource
  readonly root: string
}

export type FileNote = { readonly file: string; readonly reason: string }

export type RuleSet = {
  readonly rules: readonly Rule[]
  readonly skipped: readonly FileNote[]
  readonly notes: readonly FileNote[]
  readonly inert: number
  readonly folders: readonly string[]
}

export const MAX_FILES = 256
export const MAX_BYTES: number = 64 * 1024

export class RuleBook {
  readonly dirs: readonly ConfigPath[]
  readonly #report: (set: RuleSet) => void
  #loading: Promise<RuleSet> | null = null

  constructor(dirs: readonly ConfigPath[], report: (set: RuleSet) => void) {
    this.dirs = dirs
    this.#report = report
  }

  forget(): void {
    this.#loading = null
  }

  share(read: () => Promise<RuleSet>): Promise<RuleSet> {
    if (this.#loading !== null) return this.#loading
    const loading = read().then((set) => {
      this.#report(set)
      return set
    })
    this.#loading = loading
    return loading
  }
}

function reportLines(set: RuleSet): readonly string[] {
  const lines = [
    ...set.skipped.map((note) => 'rule file ' + note.file + ' skipped: ' + note.reason),
    ...set.notes.map((note) => 'rule file ' + note.file + ': ' + note.reason),
  ]
  if (set.inert > 0) {
    lines.push((set.inert === 1 ? '1 rule file has' : set.inert + ' rule files have') + ' no condition or question, so no feature here applies it')
  }
  return lines
}

export function rulesFor(config: ModpackConfig, receipts: Receipts): RuleBook | null {
  const users: FeatureId[] = []
  const dirs: ConfigPath[] = []
  const use = (id: FeatureId, more: readonly ConfigPath[]): void => {
    users.push(id)
    for (const dir of more) if (!dirs.some((known) => known.root === dir.root && known.path === dir.path)) dirs.push(dir)
  }
  if (config.stream_rules.enabled) use('stream_rules', config.stream_rules.ruleDirs)
  if (config.judged_rules.enabled) use('judged_rules', config.judged_rules.ruleDirs)
  if (config.omfg.enabled) use('omfg', [config.omfg.ruleDir])
  if (users.length === 0) return null
  return new RuleBook(dirs, (set) => {
    for (const line of reportLines(set)) for (const id of users) receipts.fellBack(id, line)
  })
}

const join = (base: string, tail: string): string => (tail === '' ? base : base.replace(/\/+$/, '') + '/' + tail)

export function ruleFolder(root: string, env: EnvSource, dir: ConfigPath): string | null {
  switch (dir.root) {
    case 'project':
      return join(root, dir.path)
    case 'home': {
      const home = env.get('HOME')
      return home === undefined || home === '' ? null : join(home, dir.path)
    }
    case 'absolute':
      return '/' + dir.path
    default: {
      const unknown: never = dir.root
      return unknown
    }
  }
}

function shortPath(dir: ConfigPath, name: string): string {
  const folder = dir.root === 'home' ? join('~', dir.path) : dir.root === 'absolute' ? '/' + dir.path : dir.path
  return name === '' ? folder || '.' : folder === '' ? name : join(folder, name)
}

const isMissing = (error: unknown): boolean => {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return true
  return /ENOENT\s*$/.test(error instanceof Error ? error.message : String(error))
}

type Outcome =
  | { readonly kind: 'rule'; readonly rule: Rule; readonly note: string | null }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'inert' }
  | { readonly kind: 'none' }

async function readEntry($: RuleHost, folder: string, entry: FsEntry): Promise<Outcome> {
  const filePath = folder + '/' + entry.name
  let size = entry.size
  if (entry.kind === 'dir') return { kind: 'none' }
  if (entry.kind === 'other') {
    if (!entry.isLink) return { kind: 'none' }
    let stat: FsStat
    try {
      stat = await $.fs.stat(filePath)
    } catch (error) {
      return { kind: 'skipped', reason: 'is a link that could not be followed: ' + oneLine(error) }
    }
    if (stat.kind === 'other') return { kind: 'skipped', reason: 'is a link that leads to no file' }
    if (stat.kind === 'dir') return { kind: 'none' }
    size = stat.size
  }
  if (size > MAX_BYTES) return { kind: 'skipped', reason: 'is larger than ' + MAX_BYTES / 1024 + ' KiB' }
  let text: string
  try {
    text = await $.fs.read(filePath)
  } catch (error) {
    return { kind: 'skipped', reason: 'could not be read: ' + oneLine(error) }
  }
  const parsed = parseRule(filePath, text)
  switch (parsed.kind) {
    case 'rule':
    case 'skipped':
    case 'inert':
      return parsed
    case 'disabled':
      return { kind: 'none' }
    default: {
      const unknown: never = parsed
      return unknown
    }
  }
}

async function readRules($: RuleHost, dirs: readonly ConfigPath[]): Promise<RuleSet> {
  const rules: Rule[] = []
  const skipped: FileNote[] = []
  const notes: FileNote[] = []
  const folders: string[] = []
  const names = new Set<string>()
  let inert = 0
  for (const dir of dirs) {
    const folder = ruleFolder($.root, $.env, dir)
    if (folder === null) {
      skipped.push({ file: shortPath(dir, ''), reason: 'HOME is not set' })
      continue
    }
    folders.push(folder)
    let listed: readonly FsEntry[]
    try {
      listed = await $.fs.list(folder)
    } catch (error) {
      if (!isMissing(error)) skipped.push({ file: shortPath(dir, ''), reason: 'could not be listed: ' + oneLine(error) })
      continue
    }
    const files = listed.filter((entry) => entry.name.endsWith('.md')).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    if (files.length > MAX_FILES) skipped.push({ file: shortPath(dir, ''), reason: 'holds ' + files.length + ' rule files; the first ' + MAX_FILES + ' were read' })
    const outcomes = await Promise.all(files.slice(0, MAX_FILES).map((entry) => readEntry($, folder, entry)))
    for (const [index, outcome] of outcomes.entries()) {
      const file = shortPath(dir, files[index]?.name ?? '')
      switch (outcome.kind) {
        case 'rule':
          if (names.has(outcome.rule.name)) break
          names.add(outcome.rule.name)
          rules.push(outcome.rule)
          if (outcome.note !== null) notes.push({ file, reason: outcome.note })
          break
        case 'skipped':
          skipped.push({ file, reason: outcome.reason })
          break
        case 'inert':
          inert += 1
          break
        case 'none':
          break
        default: {
          const unknown: never = outcome
          return unknown
        }
      }
    }
  }
  return { rules, skipped, notes, inert, folders }
}

export function loadRules($: RuleHost, book: RuleBook): Promise<RuleSet> {
  return book.share(() => readRules($, book.dirs))
}
