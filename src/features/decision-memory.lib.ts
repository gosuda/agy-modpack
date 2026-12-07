import * as v from '../../vendor/valibot/index.mjs'

export const AREAS = ['architecture', 'product', 'style'] as const
export type Area = (typeof AREAS)[number]

const KINDS = ['architecture_decision', 'product_decision', 'style_decision', 'constraint', 'rejected_approach', 'correction'] as const
export type Kind = (typeof KINDS)[number]
const SOURCES = ['explicit_user', 'contextual_resolution'] as const
export type Source = (typeof SOURCES)[number]

export type Friction = { readonly corrective: boolean; readonly regression: boolean; readonly subtle: boolean }

export type Delta = {
  readonly id: string
  readonly kind: Kind
  readonly statement: string
  readonly rejectedAlternative: string | null
  readonly rationale: string | null
  readonly source: Source
  readonly evidence: string
  readonly friction: Friction
  readonly session: string
  readonly at: number
}

export type Decision = { readonly area: Area; readonly topic: string; readonly statement: string }
export type Failure = { readonly at: number; readonly count: number; readonly message: string }

export type Memory = {
  readonly version: 1
  readonly decisions: readonly Decision[]
  readonly queue: readonly Delta[]
  readonly consolidatedAt: number
  readonly failure: Failure | null
}

export const MAX_DECISIONS = 120
export const MAX_QUEUE = 64
export const MAX_TEXT = 500
const MAX_TOPIC = 80
const MAX_SESSION = 128
const MIN_PROMPT_FLOOR = 2
const MINUTE = 60_000
const MAX_BACKOFF = 6 * 60 * MINUTE

export function storeKey(root: string): string {
  return 'decision-memory:' + root
}

export const EMPTY: Memory = { version: 1, decisions: [], queue: [], consolidatedAt: 0, failure: null }

const Text = v.pipe(v.string(), v.maxLength(MAX_TEXT))
const Line = v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_TEXT))
const Time = v.pipe(v.number(), v.integer(), v.minValue(0))
const FrictionSchema = v.object({ corrective: v.boolean(), regression: v.boolean(), subtle: v.boolean() })
const DecisionSchema = v.object({ area: v.picklist(AREAS), topic: v.pipe(v.string(), v.maxLength(MAX_TOPIC)), statement: Line })
const DeltaSchema = v.object({
  id: v.pipe(v.string(), v.regex(/^[0-9a-f]{16}$/)),
  kind: v.picklist(KINDS),
  statement: Line,
  rejectedAlternative: v.nullable(Text),
  rationale: v.nullable(Text),
  source: v.picklist(SOURCES),
  evidence: Line,
  friction: FrictionSchema,
  session: v.pipe(v.string(), v.maxLength(MAX_SESSION)),
  at: Time,
})
const MemoryV1 = v.object({
  version: v.literal(1),
  decisions: v.pipe(v.array(DecisionSchema), v.maxLength(MAX_DECISIONS)),
  queue: v.pipe(v.array(DeltaSchema), v.maxLength(MAX_QUEUE)),
  consolidatedAt: Time,
  failure: v.nullable(v.object({ at: Time, count: v.pipe(v.number(), v.integer(), v.minValue(1)), message: Text })),
})
const Stored = v.variant('version', [MemoryV1])
const Versioned = v.object({ version: v.number() })

export type StoredMemory = { readonly kind: 'read'; readonly memory: Memory } | { readonly kind: 'unreadable'; readonly reason: string }

export function readMemory(value: unknown): StoredMemory {
  if (value === undefined) return { kind: 'read', memory: EMPTY }
  const parsed = v.safeParse(Stored, value)
  if (parsed.success) return { kind: 'read', memory: parsed.output }
  const tagged = v.safeParse(Versioned, value)
  if (tagged.success && tagged.output.version > EMPTY.version) {
    return { kind: 'unreadable', reason: 'a newer agy-modpack saved them (form ' + tagged.output.version + ')' }
  }
  const issue = parsed.issues[0]
  const path = (issue.path ?? []).map((item) => String(item.key)).join('.')
  return { kind: 'unreadable', reason: 'they do not parse' + (path === '' ? '' : ' at ' + path) + ': ' + issue.message }
}

export type VersionedStore = {
  readonly get: (key: string) => Promise<{ readonly value: unknown; readonly version: number }>
  readonly set: (key: string, value: Memory, ifVersion: number) => Promise<boolean>
}

export type Change<T> = { readonly kind: 'write'; readonly memory: Memory; readonly result: T } | { readonly kind: 'keep'; readonly result: T }

export type Updated<T> =
  | { readonly kind: 'done'; readonly result: T }
  | { readonly kind: 'unreadable'; readonly reason: string }
  | { readonly kind: 'contended' }

export const MAX_TRIES = 5

export async function updateMemory<T>(store: VersionedStore, key: string, change: (memory: Memory) => Change<T>): Promise<Updated<T>> {
  for (let tried = 0; tried < MAX_TRIES; tried += 1) {
    const { value, version } = await store.get(key)
    const stored = readMemory(value)
    if (stored.kind === 'unreadable') return stored
    const changed = change(stored.memory)
    if (changed.kind === 'keep') return { kind: 'done', result: changed.result }
    const written = readMemory(changed.memory)
    if (written.kind === 'unreadable') return { kind: 'unreadable', reason: 'the change would not read back: ' + written.reason }
    if (await store.set(key, changed.memory, version)) return { kind: 'done', result: changed.result }
  }
  return { kind: 'contended' }
}

export function worthReading(text: string, minLength: number): boolean {
  const trimmed = text.trim()
  if (trimmed.startsWith('/')) return false
  return Array.from(trimmed).length >= Math.max(MIN_PROMPT_FLOOR, minLength)
}

export type Row = { readonly role: 'user' | 'assistant'; readonly text: string }

export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

function cleanContext(text: string, max: number): string | null {
  const cleaned = text
    .replace(/(\x60\x60\x60|~~~)[\s\S]*?\1/g, '[code omitted]')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned === '' ? null : clip(cleaned, max)
}

export function extractionInput(prompt: string, rows: readonly Row[]): string {
  const before = [...rows]
  const last = before.at(-1)
  if (last !== undefined && last.role === 'user' && last.text.trim() === prompt.trim()) before.pop()
  let previousHuman: string | null = null
  let assistant: string | null = null
  for (let index = before.length - 1; index >= 0 && (previousHuman === null || assistant === null); index -= 1) {
    const row = before[index]
    if (row === undefined) continue
    if (row.role === 'user' && previousHuman === null) previousHuman = cleanContext(row.text, 400)
    if (row.role === 'assistant' && assistant === null) assistant = cleanContext(row.text, 800)
  }
  const parts: string[] = []
  if (previousHuman !== null) parts.push('<previous-user-message purpose="referent context only, never evidence">\n' + previousHuman + '\n</previous-user-message>')
  if (assistant !== null) parts.push('<assistant-context purpose="referent context only, never evidence">\n' + assistant + '\n</assistant-context>')
  parts.push('<user-prompt>\n' + prompt + '\n</user-prompt>')
  return parts.join('\n')
}

export const EXTRACT_SYSTEM: string = [
  'You extract durable PROJECT DECISIONS from a single user prompt in a coding-agent session. Your output feeds a queue; a later consolidation pass decides what is worth remembering. You never answer the prompt itself.',
  '',
  'Reply with one JSON object, {"deltas": [...]}, holding every decision delta you can defend. An empty deltas array is a valid and common result: most prompts contain no durable decision.',
  '',
  '## What qualifies as a delta',
  '',
  'A delta is a decision the HUMAN made or explicitly accepted, about this project:',
  '- architecture_decision: runtime/component boundaries, chosen abstractions, protocol or storage direction, explicit "X over Y".',
  '- product_decision: behavior, UX, defaults, naming/terminology, scope (what is in or out of the product).',
  '- style_decision: visual/aesthetic language, presentation conventions, prose/voice rules for project-facing text.',
  '- constraint: a non-negotiable the user stated (privacy, performance envelope, compatibility, deployment).',
  "- rejected_approach: something tried or proposed that the user rejected, with the rejection's reason when given.",
  '- correction: the user corrects behavior that was previously settled.',
  '',
  'Short reply turns are decisions too when answering an assistant question: set source "contextual_resolution". Decisions stated outright use source "explicit_user".',
  '',
  '## Evidence rule (hard)',
  '',
  'evidence MUST be an exact, contiguous substring of the current user prompt: copy it byte for byte.',
  '',
  '## Friction tags',
  '',
  '- corrective: true when the user is re-stating or correcting something previously settled.',
  '- regression: true when the user reports previously-working behavior broke or drifted.',
  '- subtle: true for a non-obvious invariant a fresh agent would plausibly get wrong from the code alone.',
  '',
  '## Statement rules',
  '',
  '- Timeless and normative, no file paths, line numbers, function/type names, commit ids, or issue numbers.',
  '- Keep each statement to one line of at most ' + MAX_TEXT + ' characters.',
].join('\n')

const Optional = v.optional(v.pipe(v.string(), v.trim(), v.maxLength(MAX_TEXT)))
const CandidateDelta = v.object({
  kind: v.picklist(KINDS),
  statement: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_TEXT)),
  rejectedAlternative: Optional,
  rationale: Optional,
  source: v.picklist(SOURCES),
  evidence: v.pipe(v.string(), v.minLength(1)),
  friction: FrictionSchema,
})
const DeltasReply = v.object({ deltas: v.array(v.unknown()) })

export function replyJson(text: string): unknown {
  for (const candidate of [text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    try {
      return JSON.parse(candidate)
    } catch {
      // Try next reading.
    }
  }
  return null
}

export type Admitted = { readonly deltas: readonly Delta[]; readonly refused: number }
export type Origin = { readonly session: string; readonly at: number; readonly newId: () => string }

export function admitDeltas(reply: string, prompt: string, origin: Origin): Admitted {
  const envelope = v.safeParse(DeltasReply, replyJson(reply))
  if (!envelope.success) return { deltas: [], refused: 1 }
  const deltas: Delta[] = []
  let refused = 0
  for (const candidate of envelope.output.deltas) {
    const parsed = v.safeParse(CandidateDelta, candidate)
    if (!parsed.success || !prompt.includes(parsed.output.evidence)) {
      refused += 1
      continue
    }
    const { kind, statement, rejectedAlternative, rationale, source, evidence, friction } = parsed.output
    deltas.push({
      id: origin.newId(),
      kind,
      statement,
      rejectedAlternative: rejectedAlternative === undefined || rejectedAlternative === '' ? null : rejectedAlternative,
      rationale: rationale === undefined || rationale === '' ? null : rationale,
      source,
      evidence: clip(evidence, MAX_TEXT),
      friction,
      session: origin.session.slice(0, MAX_SESSION),
      at: origin.at,
    })
  }
  return { deltas, refused }
}

export function appendDeltas(memory: Memory, deltas: readonly Delta[]): { readonly memory: Memory; readonly dropped: number } {
  const queue = [...memory.queue, ...deltas]
  const dropped = Math.max(0, queue.length - MAX_QUEUE)
  return { memory: { ...memory, queue: queue.slice(dropped) }, dropped }
}

export function nextMergeAt(memory: Memory, minutes: number): number {
  const interval = Math.max(0, minutes) * MINUTE
  const next = memory.consolidatedAt + interval
  const { failure } = memory
  if (failure === null || failure.at < memory.consolidatedAt) return next
  const backoff = Math.min(MAX_BACKOFF, Math.max(MINUTE, interval) * 2 ** (failure.count - 1))
  return Math.max(next, failure.at + backoff)
}

export function isDue(memory: Memory, minutes: number, now: number): boolean {
  return memory.queue.length > 0 && now >= nextMergeAt(memory, minutes)
}

export function claim(memory: Memory, now: number): Memory {
  return { ...memory, consolidatedAt: now }
}

export function withFailure(memory: Memory, at: number, message: string): Memory {
  return { ...memory, failure: { at, count: (memory.failure?.count ?? 0) + 1, message: message.slice(0, MAX_TEXT) } }
}

export const CONSOLIDATE_SYSTEM: string = [
  "You are the decision memory consolidator. You maintain one list of project decisions by applying queued decision deltas to the current list.",
  '',
  'Reply with one JSON object, {"decisions": [...]}, holding the COMPLETE final list. Each decision has area ("architecture"|"product"|"style"), topic, and statement. Never output prose.',
  '',
  '## Admission law: memory is earned by friction, not by decision-existence',
  'Admit a decision only if its lineage shows regression, non-obvious subtlety from code alone, or repetition across sessions.',
  'Exclude anything already covered in project docs, global user taste, current-task state, or file/symbol identifiers.',
  'At most ' + MAX_DECISIONS + ' decisions, each statement one line of at most ' + MAX_TEXT + ' characters.',
].join('\n')

const quote = (text: string): string => JSON.stringify(text)

export function consolidationInput(memory: Memory, docs: string): string {
  const current = memory.decisions.map((decision) => '- [' + decision.area + '] (' + decision.topic + ') ' + decision.statement)
  const sessions = new Map<string, Delta[]>()
  for (const delta of [...memory.queue].sort((a, b) => a.at - b.at)) sessions.set(delta.session, [...(sessions.get(delta.session) ?? []), delta])
  const queued = [...sessions].map(([session, deltas]) =>
    [
      '### session ' + session,
      ...deltas.map((delta) => {
        const { corrective, regression, subtle } = delta.friction
        const fields = [
          'kind=' + delta.kind,
          'statement=' + quote(delta.statement),
          'evidence=' + quote(delta.evidence),
          'source=' + delta.source,
          'friction(corrective=' + corrective + ', regression=' + regression + ', subtle=' + subtle + ')',
        ]
        if (delta.rejectedAlternative !== null) fields.push('rejectedAlternative=' + quote(delta.rejectedAlternative))
        if (delta.rationale !== null) fields.push('rationale=' + quote(delta.rationale))
        return '- ' + fields.join('; ')
      }),
    ].join('\n'),
  )
  return [
    '## Current decisions',
    '',
    current.length === 0 ? '(none)' : current.join('\n'),
    '',
    '## Project docs digest (already documented: EXCLUDE anything covered here)',
    '',
    '<project-docs>',
    docs,
    '</project-docs>',
    '',
    '## Queued decision deltas, grouped per session, oldest session first',
    '',
    queued.join('\n\n'),
    '',
    'Apply the queued deltas to the current decisions under the admission law and reply with the complete final list.',
  ].join('\n')
}

const DecisionsReply = v.object({
  decisions: v.pipe(
    v.array(
      v.object({
        area: v.picklist(AREAS),
        topic: v.pipe(v.string(), v.trim(), v.maxLength(MAX_TOPIC)),
        statement: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(MAX_TEXT)),
      }),
    ),
    v.maxLength(MAX_DECISIONS),
  ),
})

const STAND_IN = /\bCCMP_(?:[A-Z0-9_]+_)?[0-9]+\b|⟦SECRET:/

export type Consolidated = { readonly kind: 'list'; readonly decisions: readonly Decision[] } | { readonly kind: 'refused'; readonly reason: string }

export function readConsolidation(reply: string, current: readonly Decision[]): Consolidated {
  const parsed = v.safeParse(DecisionsReply, replyJson(reply))
  if (!parsed.success) return { kind: 'refused', reason: 'the reply is not a list of at most ' + MAX_DECISIONS + ' decisions: ' + parsed.issues[0].message }
  const seen = new Set<string>()
  const decisions: Decision[] = []
  for (const decision of parsed.output.decisions) {
    if (seen.has(decision.statement) || STAND_IN.test(decision.topic + ' ' + decision.statement)) continue
    seen.add(decision.statement)
    decisions.push(decision)
  }
  if (decisions.length === 0 && current.length > 0) return { kind: 'refused', reason: 'the reply would wipe every decision' }
  return { kind: 'list', decisions }
}

function sameDecisions(a: readonly Decision[], b: readonly Decision[]): boolean {
  return (
    a.length === b.length &&
    a.every((decision, index) => {
      const other = b[index]
      return other !== undefined && other.area === decision.area && other.topic === decision.topic && other.statement === decision.statement
    })
  )
}

export function applyConsolidation(
  memory: Memory,
  basis: readonly Decision[],
  decisions: readonly Decision[],
  consumed: ReadonlySet<string>,
): Change<'applied' | 'superseded'> {
  if (!sameDecisions(memory.decisions, basis)) return { kind: 'keep', result: 'superseded' }
  return {
    kind: 'write',
    memory: { ...memory, decisions, queue: memory.queue.filter((delta) => !consumed.has(delta.id)), failure: null },
    result: 'applied',
  }
}

export function decisionId(statement: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < statement.length; index += 1) {
    hash ^= statement.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0').slice(0, 6)
}

const TITLES: { readonly [A in Area]: string } = { architecture: 'Architecture', product: 'Product', style: 'Style' }

function ordered(decisions: readonly Decision[]): readonly Decision[] {
  return AREAS.flatMap((area) =>
    decisions
      .map((decision, index) => ({ decision, index }))
      .filter(({ decision }) => decision.area === area)
      .sort((a, b) => a.decision.topic.localeCompare(b.decision.topic) || a.index - b.index)
      .map(({ decision }) => decision),
  )
}

const bullet = (decision: Decision): string => (decision.topic === '' ? '' : decision.topic + ': ') + decision.statement

export type Section = { readonly text: string; readonly shown: number; readonly left: number }

export function sectionText(decisions: readonly Decision[], tokenLimit: number): Section | null {
  const budget = tokenLimit * 4
  const lines = [
    '## Project decisions',
    '',
    'These decisions were made in earlier sessions of this project and earned their place by friction. Follow them unless the person overrides one.',
  ]
  let length = lines.join('\n').length
  let area: Area | null = null
  let shown = 0
  for (const decision of ordered(decisions)) {
    const added = (decision.area === area ? [] : ['', '### ' + TITLES[decision.area]]).concat('- ' + bullet(decision))
    const cost = added.join('\n').length + 1
    if (length + cost > budget) break
    lines.push(...added)
    length += cost
    area = decision.area
    shown += 1
  }
  return shown === 0 ? null : { text: lines.join('\n'), shown, left: decisions.length - shown }
}

export type Command = { readonly kind: 'list' } | { readonly kind: 'delete'; readonly id: string } | { readonly kind: 'usage' }

export function readCommand(args: string): Command {
  const words = args
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '')
  const [verb, id] = words
  if (verb === undefined) return { kind: 'list' }
  if (words.length === 2 && verb === 'delete' && id !== undefined && /^[0-9a-f]{6}$/i.test(id)) return { kind: 'delete', id: id.toLowerCase() }
  return { kind: 'usage' }
}

export const USAGE = '/decisions lists the decisions kept for this project; /decisions delete <id> forgets one.'

export type Deleted =
  | { readonly kind: 'deleted'; readonly decision: Decision }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous'; readonly count: number }

export function deleteDecision(memory: Memory, id: string): Change<Deleted> {
  const matches = memory.decisions.filter((decision) => decisionId(decision.statement) === id)
  const [decision] = matches
  if (decision === undefined) return { kind: 'keep', result: { kind: 'missing' } }
  if (matches.length > 1) return { kind: 'keep', result: { kind: 'ambiguous', count: matches.length } }
  return { kind: 'write', memory: { ...memory, decisions: memory.decisions.filter((other) => other !== decision) }, result: { kind: 'deleted', decision } }
}

const plural = (count: number, one: string, many: string): string => count + ' ' + (count === 1 ? one : many)

export function standingLine(memory: Memory, section: Section | null): string {
  const kept = plural(memory.decisions.length, 'decision', 'decisions') + ' kept, ' + memory.queue.length + ' waiting'
  if (section === null) return kept + "; none in this session's prompt"
  return kept + '; ' + section.shown + " in this session's prompt" + (section.left > 0 ? ', ' + section.left + ' past the token limit' : '')
}

export function listing(project: string, memory: Memory, minutes: number, now: number): string {
  const lines = ['Decision memory for ' + project]
  if (memory.decisions.length === 0) lines.push('', 'No decisions are kept yet.')
  let area: Area | null = null
  for (const decision of ordered(memory.decisions)) {
    if (decision.area !== area) lines.push('', TITLES[decision.area])
    area = decision.area
    lines.push('  ' + decisionId(decision.statement) + '  ' + bullet(decision))
  }
  lines.push('')
  if (memory.queue.length > 0) {
    const wait = Math.ceil((nextMergeAt(memory, minutes) - now) / MINUTE)
    lines.push(plural(memory.queue.length, 'delta waits', 'deltas wait') + ' to be merged, ' + (wait <= 0 ? 'at the next check' : 'in about ' + plural(wait, 'minute', 'minutes')) + '.')
  }
  if (memory.failure !== null) {
    const { count, message } = memory.failure
    lines.push((count === 1 ? 'The last merge failed: ' : 'The last ' + count + ' merges failed: ') + message)
  }
  lines.push("This session's prompt keeps the decisions it started with. " + USAGE)
  return lines.join('\n')
}
