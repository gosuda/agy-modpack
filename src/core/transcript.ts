import * as fs from 'node:fs/promises'
import * as path from 'node:path'

export type TranscriptToolUse = {
  readonly tool: string
  readonly input: Readonly<Record<string, unknown>>
  readonly text?: string
  readonly isError?: true
}

export type TranscriptEntry = {
  readonly stepIndex: number
  readonly type: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'GENERIC' | 'OTHER'
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly thinking: string
  readonly model: string | null
  readonly toolUses: readonly TranscriptToolUse[]
  readonly truncatedFields: readonly string[]
}

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/

export function unwrapUserRequest(raw: string): string {
  const match = USER_REQUEST_RE.exec(raw)
  return (match?.[1] ?? raw).trim()
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Readonly<Record<string, unknown>>) : null
}

function stringField(record: Readonly<Record<string, unknown>>, ...keys: readonly string[]): string {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') return val
  }
  return ''
}

function parseToolUses(raw: unknown): readonly TranscriptToolUse[] {
  if (!Array.isArray(raw)) return []
  const out: TranscriptToolUse[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (rec === null) continue
    const name = stringField(rec, 'name', 'tool')
    if (name === '') continue
    const args = asRecord(rec['args']) ?? asRecord(rec['arguments']) ?? asRecord(rec['input']) ?? {}
    out.push({ tool: name, input: args })
  }
  return out
}

export function parseTranscriptLine(line: string, lineIndex: number): TranscriptEntry | null {
  const trimmed = line.trim()
  if (trimmed === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  const rec = asRecord(parsed)
  if (rec === null) return null

  const stepIndex = typeof rec['step_index'] === 'number' && Number.isInteger(rec['step_index']) ? rec['step_index'] : lineIndex
  const rawType = typeof rec['type'] === 'string' ? rec['type'] : 'OTHER'
  const type: TranscriptEntry['type'] =
    rawType === 'USER_INPUT' || rawType === 'PLANNER_RESPONSE' || rawType === 'GENERIC' ? rawType : 'OTHER'
  const role: 'user' | 'assistant' = type === 'USER_INPUT' || rec['source'] === 'USER_EXPLICIT' ? 'user' : 'assistant'
  const rawContent = stringField(rec, 'content', 'response', 'text')
  const text = type === 'USER_INPUT' ? unwrapUserRequest(rawContent) : rawContent.trim()
  const thinking = stringField(rec, 'thinking').trim()
  const model = typeof rec['model'] === 'string' && rec['model'] !== '' ? rec['model'] : null
  const toolUses = parseToolUses(rec['tool_calls'])
  const truncatedFields = Array.isArray(rec['truncated_fields'])
    ? rec['truncated_fields'].filter((item): item is string => typeof item === 'string')
    : []

  return { stepIndex, type, role, text, thinking, model, toolUses, truncatedFields }
}

/**
 * Reads an Antigravity transcript JSONL file defensively. If any line marks
 * `truncated_fields` and a sibling `transcript_full.jsonl` exists, resolves
 * those steps from the full file while keeping parse failures non-fatal.
 */
export async function readTranscript(transcriptPath: string | undefined): Promise<readonly TranscriptEntry[]> {
  if (transcriptPath === undefined || transcriptPath.trim() === '') return []
  let raw: string
  try {
    raw = await fs.readFile(transcriptPath, 'utf8')
  } catch {
    return []
  }
  const entries = raw.split('\n').flatMap((line, index) => {
    const entry = parseTranscriptLine(line, index)
    return entry === null ? [] : [entry]
  })
  const hasTruncated = entries.some((entry) => entry.truncatedFields.length > 0)
  if (!hasTruncated || path.basename(transcriptPath) !== 'transcript.jsonl') return entries

  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl')
  let fullRaw: string
  try {
    fullRaw = await fs.readFile(fullPath, 'utf8')
  } catch {
    return entries
  }
  const byStep = new Map<number, TranscriptEntry>()
  fullRaw.split('\n').forEach((line, index) => {
    const entry = parseTranscriptLine(line, index)
    if (entry !== null) byStep.set(entry.stepIndex, entry)
  })
  return entries.map((entry) => (entry.truncatedFields.length > 0 ? (byStep.get(entry.stepIndex) ?? entry) : entry))
}

/** Last non-empty assistant response text from transcript entries. */
export function lastAssistantMessage(entries: readonly TranscriptEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (entry !== undefined && entry.type === 'PLANNER_RESPONSE' && entry.text !== '') return entry.text
  }
  return ''
}

/** Renders transcript entries as "[role] text" blocks for stop gate fallback. */
export function renderTranscript(entries: readonly TranscriptEntry[]): string {
  return entries
    .filter((entry) => (entry.type === 'USER_INPUT' || entry.type === 'PLANNER_RESPONSE') && entry.text !== '')
    .map((entry) => `[${entry.role}] ${entry.text}`)
    .join('\n\n')
}
