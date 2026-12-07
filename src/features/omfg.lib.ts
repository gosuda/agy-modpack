import * as v from '../../vendor/valibot/index.mjs'
import { RE2JS } from '../../vendor/re2js/index.js'
import { utf8Length } from '../core/judge.lib'
import { MAX_BYTES } from '../core/rules'
import { parseRule, serializeRule, type RuleFields } from '../core/rules.lib'

export const MAX_NAME = 64
export const ITEM_MAX = 4_000
export const CONVERSATION_MAX = 40_000

export const MECHANICS: string = [
  '<omfg>',
  'The user is frustrated about recurring agent behavior.',
  'Author ONE rule that would have caught the offending behavior in the conversation below.',
  '',
  'Rule mechanics:',
  '- A rule is a markdown file with YAML frontmatter. Its body is shown to the agent as correction guidance when the rule triggers.',
  '- `scope` is an allowlist of checked outputs:',
  '  - `text` = assistant replies. `tool` = every tool call.',
  '  - `tool:<name>(<glob>)` = one tool, only when its file path matches the glob, e.g. `tool:write(*.rb)`, `tool:edit(*.ts)`. Canonical aliases `write`, `edit`, `bash`, `read` match both Antigravity CLI and IDE tools.',
  '- edit/write calls are checked as the source text they write; bash calls as CommandLine; other tool calls as JSON arguments.',
  '- Two trigger kinds:',
  '  - `condition`: RE2 regular expressions, matched against the output. RE2 has no lookaround and no backreferences. A match on a tool call can stop the call before it runs.',
  '  - `question`: a natural-language yes/no question a small classifier answers after the output completes. Never interrupts: the offending output already took effect, and the body arrives later as a warning.',
  '',
  'Trigger choice:',
  '- Prefer `condition`. It is exact, free, and can stop a tool call before damage.',
  '- Use `question` ONLY when no pattern can catch the behavior without false positives: semantic claims, tone, reasoning quality, intent.',
  '- `question` MUST be answerable from the output alone; yes MUST mean the rule is violated.',
  '- With `question`, add a `condition` prefilter when the offending output always contains a literal cue.',
  '',
  'Output contract:',
  '- Emit one JSON object with fields: `name`, `description`, `scope`, `body`, and at least one of `condition`, `question`.',
  '- `name` MUST be kebab-case.',
  '- `description` MUST be a one-line summary.',
  '- `condition`: string or string array. `question`: one string.',
  '- Escape regex backslashes for JSON exactly once: `"\\\\beval\\\\s*\\\\("`.',
  '- `scope` MUST be a string or string array, as narrow as the complaint allows.',
  '- `body` MUST be markdown guidance explaining the right behavior concisely.',
  '</omfg>',
].join('\n')

export function extractJson(text: string): string | null {
  const trimmed = text.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]
  return (fenced === undefined ? null : balancedObject(fenced)) ?? balancedObject(trimmed)
}

function balancedObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let isEscaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (isEscaped) isEscaped = false
      else if (char === '\\') isEscaped = true
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

export function ruleName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/["'`]/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, MAX_NAME)
    .replace(/[-_]+$/, '')
}

const List = v.pipe(
  v.union([v.string(), v.array(v.string())], 'must be a string or an array of strings'),
  v.transform((value) => [...new Set((typeof value === 'string' ? [value] : value).map((item) => item.trim()).filter((item) => item !== ''))]),
)
const Optional = v.optional(v.string('must be a string'))

const DraftFields = v.object({
  name: Optional,
  description: Optional,
  desc: Optional,
  condition: v.optional(List),
  cond: v.optional(List),
  question: Optional,
  scope: v.optional(List),
  body: Optional,
})

export type Draft = { readonly kind: 'draft'; readonly name: string; readonly text: string; readonly rule: RuleFields['kind'] }
export type Drafted = Draft | { readonly kind: 'refused'; readonly reason: string; readonly candidate: string }

function condition(source: string): { readonly source: string } | { readonly reason: string } {
  const compiles = (pattern: string): string | null => {
    try {
      RE2JS.compile(pattern)
      return null
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  const failed = compiles(source)
  if (failed === null) return { source }
  const unescaped = source.replace(/\\\\/g, '\\')
  if (unescaped !== source && compiles(unescaped) === null) return { source: unescaped }
  return { reason: 'condition ' + JSON.stringify(source) + ' is not an RE2 pattern: ' + failed }
}

const text = (value: string | undefined): string => value?.trim() ?? ''

export function readDraft(reply: string, folder: string): Drafted {
  const json = extractJson(reply)
  const refused = (reason: string): Drafted => ({ kind: 'refused', reason, candidate: json ?? reply.trim() })
  if (json === null) return refused('the reply holds no JSON object')
  let payload: unknown
  try {
    payload = JSON.parse(json)
  } catch (error) {
    return refused('the JSON is not valid: ' + (error instanceof Error ? error.message : String(error)))
  }
  const parsed = v.safeParse(DraftFields, payload)
  if (!parsed.success) {
    const issue = parsed.issues[0]
    return refused((v.getDotPath(issue) ?? 'a field') + ' ' + issue.message)
  }
  const draft = parsed.output
  const name = ruleName(draft.name ?? '')
  if (name === '') return refused('the name must hold a letter or a digit')
  const description = text(draft.description ?? draft.desc).replace(/\s+/g, ' ')
  if (description === '') return refused('the draft needs a non-empty description')
  const question = text(draft.question)
  const raw = draft.condition ?? draft.cond ?? []
  if (raw.length === 0 && question === '') return refused('the draft needs a condition or a question')
  const scope = draft.scope ?? []
  if (scope.length === 0) return refused('the draft needs at least one scope')
  const body = text(draft.body?.replace(/\r\n?/g, '\n'))
  if (body === '') return refused('the draft needs a non-empty body')
  const conditions: string[] = []
  for (const source of raw) {
    const read = condition(source)
    if ('reason' in read) return refused(read.reason)
    if (!conditions.includes(read.source)) conditions.push(read.source)
  }

  const base = { name, description, conditions, scope, globs: [], agents: [], interruptMode: null, repeatMode: null, body }
  const fields: RuleFields = question === '' ? { ...base, kind: 'pattern' } : { ...base, kind: 'judged', question }
  const file = serializeRule(fields)
  if (utf8Length(file) > MAX_BYTES) return refused('the rule file would be larger than ' + MAX_BYTES / 1024 + ' KiB')
  const loaded = parseRule(folder + '/' + name + '.md', file)
  switch (loaded.kind) {
    case 'rule':
      return loaded.rule.kind === fields.kind ? { kind: 'draft', name, text: file, rule: fields.kind } : refused('the rule reads back as another kind')
    case 'skipped':
      return refused(loaded.reason)
    case 'disabled':
    case 'inert':
      return refused('the rule reads back as ' + loaded.kind)
    default: {
      const unknown: never = loaded
      return unknown
    }
  }
}
