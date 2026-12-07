import * as v from '../../vendor/valibot/index.mjs'
import type { Settings } from '../core/config'

export type Priority = Settings['priority_review']['minPriority']
export const PRIORITIES: readonly Priority[] = ['P0', 'P1', 'P2', 'P3']

export type Hunk = { readonly oldStart: number; readonly oldLines: number; readonly newStart: number; readonly newLines: number }

export type DiffFile = {
  readonly path: string
  readonly diff: string
  readonly added: number
  readonly removed: number
  readonly hunks: readonly Hunk[]
}

export type Excluded = { readonly path: string; readonly reason: string; readonly added: number; readonly removed: number }
export type Snapshot = { readonly files: readonly DiffFile[]; readonly excluded: readonly Excluded[] }

const EXCLUDED: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  { pattern: /\.lock$/, reason: 'lock file' },
  { pattern: /-lock\.(json|yaml|yml)$/, reason: 'lock file' },
  { pattern: /package-lock\.json$/, reason: 'lock file' },
  { pattern: /pnpm-lock\.yaml$/, reason: 'lock file' },
  { pattern: /\.min\.(js|css)$/, reason: 'minified' },
  { pattern: /\.generated\./, reason: 'generated' },
  { pattern: /\.snap$/, reason: 'snapshot' },
  { pattern: /\.map$/, reason: 'source map' },
  { pattern: /^dist\//, reason: 'build output' },
  { pattern: /^build\//, reason: 'build output' },
  { pattern: /^out\//, reason: 'build output' },
  { pattern: /node_modules\//, reason: 'vendor' },
  { pattern: /vendor\//, reason: 'vendor' },
  { pattern: /\.(png|jpg|jpeg|gif|ico|webp|avif)$/i, reason: 'image' },
  { pattern: /\.(woff|woff2|ttf|eot|otf)$/i, reason: 'font' },
  { pattern: /\.(pdf|zip|tar|gz|rar|7z)$/i, reason: 'binary' },
]

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export function parseDiff(patch: string): Snapshot {
  const files: DiffFile[] = []
  const excluded: Excluded[] = []
  for (const section of patch.split(/^(?=diff --git )/m)) {
    if (!section.startsWith('diff --git ')) continue
    const diff = section.replace(/\r?\n$/, '')
    const { oldPath, newPath } = sectionPaths(diff)
    const filePath = newPath ?? oldPath
    if (filePath === null) continue
    const { added, removed, hunks } = rows(diff)
    const reason = EXCLUDED.find((entry) => entry.pattern.test(filePath))?.reason
    if (reason === undefined) files.push({ path: filePath, diff, added, removed, hunks })
    else excluded.push({ path: filePath, reason, added, removed })
  }
  return { files, excluded }
}

function rows(diff: string): { readonly added: number; readonly removed: number; readonly hunks: readonly Hunk[] } {
  const hunks: Hunk[] = []
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    const hunk = HUNK.exec(line)
    if (hunk !== null) {
      hunks.push({
        oldStart: Number(hunk[1]),
        oldLines: hunk[2] === undefined ? 1 : Number(hunk[2]),
        newStart: Number(hunk[3]),
        newLines: hunk[4] === undefined ? 1 : Number(hunk[4]),
      })
      continue
    }
    if (hunks.length === 0) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return { added, removed, hunks }
}

const ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\x0b' }
const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

export function decodePath(token: string): string {
  if (!(token.length >= 2 && token.startsWith('"') && token.endsWith('"'))) return token
  const bytes: number[] = []
  const body = token.slice(1, -1)
  let index = 0
  while (index < body.length) {
    const character = String.fromCodePoint(body.codePointAt(index) ?? 0)
    index += character.length
    if (character !== '\\') {
      bytes.push(...ENCODER.encode(character))
      continue
    }
    const escaped = body[index]
    if (escaped === undefined) break
    index += 1
    const decoded = ESCAPES[escaped]
    if (decoded !== undefined) {
      bytes.push(...ENCODER.encode(decoded))
      continue
    }
    if (/[0-7]/.test(escaped)) {
      let octal = escaped
      while (octal.length < 3 && /[0-7]/.test(body[index] ?? '')) {
        octal += body[index]
        index += 1
      }
      bytes.push(Number.parseInt(octal, 8))
      continue
    }
    bytes.push(...ENCODER.encode(escaped))
  }
  return DECODER.decode(Uint8Array.from(bytes))
}

function sidePath(token: string): string | null {
  const decoded = decodePath(token)
  if (decoded === '' || decoded === '/dev/null') return null
  const stripped = decoded.replace(/^[ab]\//, '')
  return stripped === '' ? null : stripped
}

function quotedToken(text: string, offset: number): { readonly token: string; readonly next: number } | null {
  if (text[offset] !== '"') return null
  let index = offset + 1
  let isEscaped = false
  while (index < text.length) {
    const character = text[index]
    index += 1
    if (character === '"' && !isEscaped) return { token: text.slice(offset, index), next: index }
    isEscaped = character === '\\' && !isEscaped
  }
  return null
}

function headerTokens(rest: string): readonly [string, string] | null {
  if (rest.startsWith('"')) {
    const left = quotedToken(rest, 0)
    if (left === null || rest[left.next] !== ' ') return null
    const right = rest.slice(left.next + 1)
    if (right.startsWith('"')) {
      const quoted = quotedToken(right, 0)
      return quoted !== null && quoted.next === right.length ? [left.token, quoted.token] : null
    }
    return right === '' ? null : [left.token, right]
  }
  if (rest.endsWith('"')) {
    let from = 0
    for (;;) {
      const space = rest.indexOf(' "', from)
      if (space < 0) break
      const right = quotedToken(rest, space + 1)
      if (right !== null && right.next === rest.length && space > 0) return [rest.slice(0, space), right.token]
      from = space + 1
    }
  }
  const candidates: (readonly [string, string])[] = []
  for (let from = 0; ; ) {
    const at = rest.indexOf(' b/', from)
    if (at < 0) break
    candidates.push([rest.slice(0, at), rest.slice(at + 1)])
    from = at + 1
  }
  const same = candidates.find(([left, right]) => left.slice(2) === right.slice(2))
  return same ?? candidates[0] ?? null
}

function markerPath(payload: string): string | null {
  if (payload.startsWith('"')) {
    const quoted = quotedToken(payload, 0)
    return quoted === null ? null : sidePath(quoted.token)
  }
  const tab = payload.lastIndexOf('\t')
  return sidePath(tab < 0 ? payload : payload.slice(0, tab))
}

export function sectionPaths(section: string): { readonly oldPath: string | null; readonly newPath: string | null } {
  const lines = section.split('\n')
  const tokens = headerTokens((lines[0] ?? '').slice('diff --git '.length))
  let oldPath = tokens === null ? null : sidePath(tokens[0])
  let newPath = tokens === null ? null : sidePath(tokens[1])
  for (const line of lines.slice(1)) {
    if (line.startsWith('@@') || line === 'GIT binary patch') break
    if (line.startsWith('new file mode ')) oldPath = null
    else if (line.startsWith('deleted file mode ')) newPath = null
    else if (line.startsWith('rename from ')) oldPath = decodePath(line.slice('rename from '.length)) || null
    else if (line.startsWith('rename to ')) newPath = decodePath(line.slice('rename to '.length)) || null
    else if (line.startsWith('--- ')) oldPath = markerPath(line.slice(4))
    else if (line.startsWith('+++ ')) newPath = markerPath(line.slice(4))
  }
  return { oldPath, newPath }
}

const linesOf = (file: DiffFile): number => file.added + file.removed

export function reviewerCount(files: readonly DiffFile[], max: number): number {
  const lines = files.reduce((sum, file) => sum + linesOf(file), 0)
  const count = files.length
  let recommended: number
  if (lines < 100 || count <= 2) recommended = 1
  else if (lines < 500) recommended = Math.min(2, count)
  else if (lines < 2000) recommended = Math.min(4, Math.ceil(count / 3))
  else if (lines < 5000) recommended = Math.min(8, Math.ceil(count / 2))
  else recommended = Math.min(16, count)
  return Math.max(1, Math.min(recommended, max))
}

const byPath = (a: DiffFile, b: DiffFile): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

export function shareFiles(files: readonly DiffFile[], count: number): readonly (readonly DiffFile[])[] {
  const sorted = [...files].sort(byPath)
  const shares = Math.max(1, Math.min(count, sorted.length))
  const total = sorted.reduce((sum, file) => sum + Math.max(1, linesOf(file)), 0)
  const result: DiffFile[][] = []
  let current: DiffFile[] = []
  let sum = 0
  sorted.forEach((file, index) => {
    current.push(file)
    sum += Math.max(1, linesOf(file))
    const filesLeft = sorted.length - index - 1
    const sharesLeft = shares - result.length - 1
    if (sharesLeft === 0) return
    if (filesLeft === sharesLeft || (sum >= (total * (result.length + 1)) / shares && filesLeft >= sharesLeft)) {
      result.push(current)
      current = []
    }
  })
  if (current.length > 0) result.push(current)
  return result
}

export type Change = {
  readonly root: string
  readonly range: string
  readonly snapshot: Snapshot
  readonly untracked: number | null
}

export const SHARE_LIMIT = 64_000
export type Task = { readonly prompt: string; readonly cut: readonly string[] }

const plusMinus = (file: { readonly added: number; readonly removed: number }): string => '+' + file.added + ' −' + file.removed

export function task(change: Change, shares: readonly (readonly DiffFile[])[], index: number, runId: string): Task {
  const own = shares[index] ?? []
  const others = shares.flatMap((share, at) => (at === index ? [] : share.map((file) => file.path)))
  const shown: string[] = []
  const cut: string[] = []
  let room = SHARE_LIMIT
  for (const file of own) {
    if (file.diff.length <= room) {
      shown.push(file.diff)
      room -= file.diff.length
      continue
    }
    const headers = file.diff.split('\n').filter((line) => HUNK.test(line))
    shown.push('diff of ' + file.path + ' (' + plusMinus(file) + ') left out, as it is too long; its hunks:\n' + headers.join('\n'))
    cut.push(file.path)
  }
  const lines = [
    `Review share ${index + 1} of ${shares.length} of a code change, for /prio-review (runId: ${runId}, shareIndex: ${index}).`,
    '',
    'Repository: ' + change.root + '. Paths below are relative to it; read a file as ' + change.root + '/<path>.',
    'Change: ' + change.range + '.',
    '',
    'Your files:',
    ...own.map((file) => '- ' + file.path + ' (' + plusMinus(file) + ')'),
  ]
  if (others.length > 0) {
    lines.push('', 'Other reviewers have the other ' + others.length + ' changed files: ' + others.slice(0, 40).join(', ') + (others.length > 40 ? ', and more' : '') + '. Read them when a change in your files reaches into them, and report findings in your own files.')
  }
  if (cut.length > 0) lines.push('', 'The diffs of ' + cut.join(', ') + ' are too long to show. Read those files around each hunk listed for them.')
  lines.push('', `When finished, call the MCP tool review_submit with runId=${JSON.stringify(runId)}, shareIndex=${index}, overall_correctness, explanation, confidence, and findings.`)
  lines.push('', 'The diff of your files:', '', '<diff>', ...shown, '</diff>')
  return { prompt: lines.join('\n'), cut }
}

export const FINDING_PROPERTIES: Readonly<Record<string, unknown>> = {
  title: { type: 'string', description: 'Imperative, at most 80 characters.' },
  body: { type: 'string', description: 'One paragraph: the bug, what triggers it, its impact.' },
  priority: { type: 'string', enum: PRIORITIES, description: 'P0 blocks release; P1 fix next cycle; P2 fix eventually; P3 nice to have.' },
  confidence: { type: 'number', minimum: 0, maximum: 1, description: 'How sure you are it is a real bug.' },
  file_path: { type: 'string', description: 'The changed file, as your task names it.' },
  line_start: { type: 'integer', minimum: 1, description: 'First line, in the file as it is now.' },
  line_end: { type: 'integer', minimum: 1, description: 'Last line; at most 10 lines, overlapping a hunk of the diff.' },
}

export const MAX_FINDINGS = 50

export type Finding = {
  readonly title: string
  readonly body: string
  readonly priority: Priority
  readonly confidence: number
  readonly path: string
  readonly lineStart: number
  readonly lineEnd: number
}

export type Review = {
  readonly verdict: 'correct' | 'incorrect'
  readonly explanation: string
  readonly confidence: number
  readonly findings: readonly Finding[]
}

const stripped = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[^\P{Cc}\n]|\p{Cf}/gu, '')
const paragraph = (text: string): string => stripped(text).trim()
const line = (text: string): string => stripped(text).replace(/\s+/g, ' ').trim()

function textField(what: string, max: number, shape: (raw: string) => string) {
  return v.pipe(
    v.string(what + ' must be text'),
    v.transform(shape),
    v.nonEmpty(what + ' must not be empty'),
    v.maxLength(max, what + ' must be at most ' + max + ' characters'),
  )
}

function share(what: string) {
  const message = what + ' must be a number from 0 to 1'
  return v.pipe(v.number(message), v.minValue(0, message), v.maxValue(1, message))
}

function lineNumber(what: string) {
  const message = what + ' must be a whole number from 1'
  return v.pipe(v.number(message), v.integer(message), v.minValue(1, message))
}

const FindingInput = v.pipe(
  v.object(
    {
      title: textField('title', 120, line),
      body: textField('body', 2000, paragraph),
      priority: v.picklist(PRIORITIES, 'priority must be P0, P1, P2 or P3'),
      confidence: share('confidence'),
      file_path: textField('file_path', 1024, line),
      line_start: lineNumber('line_start'),
      line_end: lineNumber('line_end'),
    },
    'a finding must be an object with title, body, priority, confidence, file_path, line_start and line_end',
  ),
  v.check((finding) => finding.line_end < 1 || finding.line_end >= finding.line_start, 'line_end must not come before line_start'),
  v.check((finding) => finding.line_start < 1 || finding.line_end - finding.line_start < 10, 'a finding covers at most 10 lines'),
)

const SubmissionInput = v.pipe(
  v.object(
    {
      overall_correctness: v.picklist(['correct', 'incorrect'], 'overall_correctness must be "correct" or "incorrect"'),
      explanation: textField('explanation', 1000, paragraph),
      confidence: share('confidence'),
      findings: v.pipe(v.array(FindingInput, 'findings must be a list'), v.maxLength(MAX_FINDINGS, 'findings holds at most ' + MAX_FINDINGS + '; keep the most important')),
    },
    'the review must be an object with overall_correctness, explanation, confidence and findings',
  ),
  v.check(
    (review) => review.overall_correctness === 'incorrect' || review.findings.every((finding) => finding.priority === 'P2' || finding.priority === 'P3'),
    'a review with a P0 or P1 finding must say overall_correctness "incorrect"',
  ),
  v.check((review) => review.overall_correctness === 'correct' || review.findings.length > 0, 'a review that says "incorrect" must list the findings that make it so'),
)

export type Scope = { readonly root: string; readonly hunks: ReadonlyMap<string, readonly Hunk[]> }

export function scopeOf(root: string, files: readonly DiffFile[]): Scope {
  return { root, hunks: new Map(files.map((file) => [file.path, file.hunks])) }
}

const overlaps = (start: number, end: number, from: number, lines: number): boolean => start <= from + Math.max(lines, 1) - 1 && end >= from

function isInHunks(hunks: readonly Hunk[], start: number, end: number): boolean {
  return hunks.some((hunk) => overlaps(start, end, hunk.newStart, hunk.newLines) || overlaps(start, end, hunk.oldStart, hunk.oldLines))
}

function where(path: readonly { readonly key: unknown }[] | undefined): string {
  if (path === undefined) return ''
  return path.map((item) => (typeof item.key === 'number' ? '[' + item.key + ']' : (typeof item.key === 'string' ? '.' + item.key : ''))).join('').replace(/^\./, '') + ': '
}

export type Submission = { readonly kind: 'review'; readonly review: Review } | { readonly kind: 'refused'; readonly reason: string }

export function readSubmission(input: unknown, scope: Scope): Submission {
  const parsed = v.safeParse(SubmissionInput, input)
  if (!parsed.success) {
    const problems = [...new Set(parsed.issues.map((issue) => (issue.input === undefined && issue.path !== undefined ? where(issue.path).replace(/: $/, '') + ' is missing' : where(issue.path) + issue.message)))]
    return { kind: 'refused', reason: problems.join('; ') }
  }
  const problems: string[] = []
  const findings: Finding[] = []
  parsed.output.findings.forEach((finding, index) => {
    const rel = relative(scope.root, finding.file_path)
    const hunks = scope.hunks.get(rel)
    if (hunks === undefined) {
      problems.push('findings[' + index + '].file_path: ' + JSON.stringify(finding.file_path) + ' is not a changed file of this share; use a path from your task')
      return
    }
    if (!isInHunks(hunks, finding.line_start, finding.line_end)) {
      problems.push('findings[' + index + ']: lines ' + finding.line_start + '-' + finding.line_end + ' of ' + rel + ' touch none of its changed hunks; anchor the finding on lines the change touches')
      return
    }
    findings.push({ title: finding.title, body: finding.body, priority: finding.priority, confidence: finding.confidence, path: rel, lineStart: finding.line_start, lineEnd: finding.line_end })
  })
  if (problems.length > 0) return { kind: 'refused', reason: problems.join('; ') }
  const { overall_correctness: verdict, explanation, confidence } = parsed.output
  return { kind: 'review', review: { verdict, explanation, confidence, findings } }
}

function relative(root: string, filePath: string): string {
  const prefix = root.endsWith('/') ? root : root + '/'
  const inside = filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath
  return inside.replace(/^(?:\.\/)+/, '')
}

export type Outcome = { readonly review: Review } | { readonly review: null; readonly reason: string }

export type Verdict =
  | { readonly kind: 'correct'; readonly confidence: number }
  | { readonly kind: 'incorrect'; readonly confidence: number }
  | { readonly kind: 'incomplete' }

export type Merged = {
  readonly verdict: Verdict
  readonly findings: readonly Finding[]
  readonly counts: Readonly<Record<Priority, number>>
  readonly dropped: number
}

const rank = (priority: Priority): number => PRIORITIES.indexOf(priority)

function order(a: Finding, b: Finding): number {
  return rank(a.priority) - rank(b.priority) || b.confidence - a.confidence || compare(a.path, b.path) || a.lineStart - b.lineStart || a.lineEnd - b.lineEnd || compare(a.title, b.title) || compare(a.body, b.body)
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function merge(outcomes: readonly Outcome[], minPriority: Priority): Merged {
  const reviews = outcomes.flatMap((outcome) => (outcome.review === null ? [] : [outcome.review]))
  const wrong = reviews.filter((review) => review.verdict === 'incorrect')
  let verdict: Verdict
  if (wrong.length > 0) verdict = { kind: 'incorrect', confidence: Math.max(...wrong.map((review) => review.confidence)) }
  else if (reviews.length > 0 && reviews.length === outcomes.length) verdict = { kind: 'correct', confidence: Math.min(...reviews.map((review) => review.confidence)) }
  else verdict = { kind: 'incomplete' }
  const all = reviews.flatMap((review) => review.findings)
  const findings = all.filter((finding) => rank(finding.priority) <= rank(minPriority)).sort(order)
  const counts: Record<Priority, number> = { P0: 0, P1: 0, P2: 0, P3: 0 }
  for (const finding of findings) counts[finding.priority] += 1
  return { verdict, findings, counts, dropped: all.length - findings.length }
}

const fixed = (n: number): string => n.toFixed(2)

function verdictText(merged: Merged, outcomes: readonly Outcome[]): string {
  const { verdict } = merged
  switch (verdict.kind) {
    case 'correct':
      return 'correct, confidence ' + fixed(verdict.confidence)
    case 'incorrect':
      return 'incorrect, confidence ' + fixed(verdict.confidence)
    case 'incomplete': {
      const missing = outcomes.filter((outcome) => outcome.review === null).length
      return 'incomplete: ' + missing + ' of ' + outcomes.length + (outcomes.length === 1 ? ' reviewer' : ' reviewers') + ' sent no review'
    }
    default: {
      const unknownVerdict: never = verdict
      return unknownVerdict
    }
  }
}

function countsText(merged: Merged, minPriority: Priority): string {
  const shown = PRIORITIES.filter((priority) => rank(priority) <= rank(minPriority))
  const counts = shown.map((priority) => priority + ' ' + merged.counts[priority]).join(' · ')
  return merged.dropped === 0 ? counts : counts + ' (' + merged.dropped + ' below ' + minPriority + ' not listed)'
}

const anchor = (finding: Finding): string => finding.path + ':' + finding.lineStart + (finding.lineEnd > finding.lineStart ? '-' + finding.lineEnd : '')

function totals(change: Change): string {
  const { files } = change.snapshot
  const added = files.reduce((sum, file) => sum + file.added, 0)
  const removed = files.reduce((sum, file) => sum + file.removed, 0)
  return files.length + (files.length === 1 ? ' file' : ' files') + ', +' + added + ' −' + removed
}

export type PersistedReviewRun = {
  readonly runId: string
  readonly change: Change
  readonly sharePaths: readonly (readonly string[])[]
  readonly cut: readonly string[]
  readonly minPriority: Priority
  readonly submissions: { readonly [shareIndex: string]: Review }
}

export function reportTextFromRun(run: PersistedReviewRun): string {
  const outcomes: Outcome[] = run.sharePaths.map((_, index) => {
    const sub = run.submissions[String(index)]
    return sub === undefined ? { review: null, reason: 'it ended without calling review_submit' } : { review: sub }
  })
  const merged = merge(outcomes, run.minPriority)
  const lines = [
    'Priority review of ' + run.change.range + ' in ' + run.change.root + ': ' + totals(run.change) + ', ' + outcomes.length + (outcomes.length === 1 ? ' reviewer.' : ' reviewers.'),
    'Verdict: ' + verdictText(merged, outcomes) + '.',
    'Findings: ' + countsText(merged, run.minPriority) + '.',
  ]
  merged.findings.forEach((finding, index) => {
    lines.push('', index + 1 + '. [' + finding.priority + '] ' + finding.title, '   ' + anchor(finding) + ' · confidence ' + fixed(finding.confidence), ...finding.body.split('\n').map((row) => '   ' + row))
  })
  lines.push('', 'Reviewers:')
  outcomes.forEach((outcome, index) => {
    const files = (run.sharePaths[index] ?? []).join(', ')
    const head = '- ' + (index + 1) + '/' + outcomes.length + ' (' + files + '): '
    lines.push(outcome.review === null ? head + 'no review, as ' + outcome.reason + '. Its files were not reviewed.' : head + outcome.review.verdict + ', confidence ' + fixed(outcome.review.confidence) + '. ' + line(outcome.review.explanation))
  })
  const { excluded } = run.change.snapshot
  if (excluded.length > 0) lines.push('', 'Not reviewed: ' + excluded.map((file) => file.path + ' (' + file.reason + ')').join(', ') + '.')
  const { untracked } = run.change
  if (untracked !== null && untracked > 0) lines.push('Not reviewed: ' + untracked + (untracked === 1 ? ' untracked file, which is' : ' untracked files, which are') + ' not in the diff (git add -N includes them).')
  if (run.cut.length > 0) lines.push('Shown in part: ' + run.cut.join(', ') + '; the diff was too long, so its reviewer had the hunk headers and the file.')
  return lines.join('\n')
}

export function nothingText(change: Change): string {
  const { excluded } = change.snapshot
  const parts = ['Nothing to review in ' + change.range + '.']
  if (excluded.length > 0) parts.push('Every changed file is excluded: ' + excluded.map((file) => file.path + ' (' + file.reason + ')').join(', ') + '.')
  if (change.untracked !== null && change.untracked > 0) parts.push(change.untracked + (change.untracked === 1 ? ' untracked file is' : ' untracked files are') + ' not in the diff; git add -N includes them.')
  return parts.join(' ')
}

export function receivedText(review: Review): string {
  const count = review.findings.length
  return 'Review received: ' + count + (count === 1 ? ' finding' : ' findings') + ', verdict ' + review.verdict + '.'
}

const BaseInput = v.pipe(
  v.string(),
  v.trim(),
  v.maxLength(256, 'the base must be at most 256 characters'),
  v.check((text) => !/\s/.test(text), '/prio-review takes one argument: the base to compare with, such as main or HEAD~3'),
  v.check((text) => !text.startsWith('-'), 'the base must name a branch, tag or commit, not an option'),
  v.check((text) => !/[\p{Cc}\p{Cf}]/u.test(text), 'the base must not hold control characters'),
)

export type Args = { readonly kind: 'base'; readonly base: string | null } | { readonly kind: 'refused'; readonly reason: string }

export function readArgs(args: string): Args {
  const trimmed = args.trim()
  if (trimmed === '') return { kind: 'base', base: null }
  const parsed = v.safeParse(BaseInput, trimmed)
  return parsed.success ? { kind: 'base', base: parsed.output } : { kind: 'refused', reason: parsed.issues[0].message }
}
