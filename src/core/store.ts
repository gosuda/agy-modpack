import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import * as v from '../../vendor/valibot/index.mjs'
import { parse, refusal, type ParseResult } from './config'
import { PLUGIN } from './features'
import { Receipts } from './receipts'

export type PendingStep = {
  readonly systemMessage: string
  readonly userMarkdown?: string | undefined
}

export type EditTurnFile = {
  readonly file: string
  readonly texts: readonly string[]
  readonly edits: number
}

export type StreamFiredEntry = {
  readonly rule: string
  readonly at: number
  readonly refused: boolean
}

export type JudgedWarnedEntry = {
  readonly rule: string
  readonly at: number
}

export type WatchdogSeenEntry = {
  readonly key: string
  readonly rank: number
}

export type WatchdogPersistedState = {
  readonly interval: number
  readonly immuneTurns: number
  readonly counted: number
  readonly sinceBlocker: number | null
  readonly blocker: 'none' | 'sent' | 'entered'
  readonly isInterrupted: boolean
  readonly seen: readonly WatchdogSeenEntry[]
  readonly failures: number
  readonly halted: boolean
}

export type ConversationState = {
  readonly version: 1
  lastUserInput: string | null
  lastProseStepIdx: number
  lastWatchdogStepIdx: number
  pendingSteps: PendingStep[]
  loopGuard: readonly (readonly [string, number])[]
  editOverrides: readonly string[]
  editTurnChanges: readonly EditTurnFile[]
  streamStep: number
  streamFired: readonly StreamFiredEntry[]
  judgedTurn: number
  judgedWarnedAt: readonly JudgedWarnedEntry[]
  diagramReadMermaid: string
  diagramRedrawState: 'none' | 'asked'
  watchdog: WatchdogPersistedState
  judgeStoppedCause: string | null
}

const PendingStepSchema = v.object({
  systemMessage: v.string(),
  userMarkdown: v.optional(v.string()),
})

const EditTurnFileSchema = v.object({
  file: v.string(),
  texts: v.array(v.string()),
  edits: v.number(),
})

const WatchdogStateSchema = v.object({
  interval: v.number(),
  immuneTurns: v.number(),
  counted: v.number(),
  sinceBlocker: v.nullable(v.number()),
  blocker: v.picklist(['none', 'sent', 'entered']),
  isInterrupted: v.boolean(),
  seen: v.array(v.object({ key: v.string(), rank: v.number() })),
  failures: v.number(),
  halted: v.boolean(),
})

const ConversationStateSchema = v.object({
  version: v.literal(1),
  lastUserInput: v.nullable(v.string()),
  lastProseStepIdx: v.number(),
  lastWatchdogStepIdx: v.number(),
  pendingSteps: v.array(PendingStepSchema),
  loopGuard: v.array(v.tuple([v.string(), v.number()])),
  editOverrides: v.array(v.string()),
  editTurnChanges: v.array(EditTurnFileSchema),
  streamStep: v.number(),
  streamFired: v.array(v.object({ rule: v.string(), at: v.number(), refused: v.boolean() })),
  judgedTurn: v.number(),
  judgedWarnedAt: v.array(v.object({ rule: v.string(), at: v.number() })),
  diagramReadMermaid: v.string(),
  diagramRedrawState: v.picklist(['none', 'asked']),
  watchdog: WatchdogStateSchema,
  judgeStoppedCause: v.nullable(v.string()),
})

export function emptyConversationState(): ConversationState {
  return {
    version: 1,
    lastUserInput: null,
    lastProseStepIdx: -1,
    lastWatchdogStepIdx: -1,
    pendingSteps: [],
    loopGuard: [],
    editOverrides: [],
    editTurnChanges: [],
    streamStep: 0,
    streamFired: [],
    judgedTurn: 0,
    judgedWarnedAt: [],
    diagramReadMermaid: '',
    diagramRedrawState: 'none',
    watchdog: {
      interval: 1,
      immuneTurns: 3,
      counted: 0,
      sinceBlocker: null,
      blocker: 'none',
      isInterrupted: false,
      seen: [],
      failures: 0,
      halted: false,
    },
    judgeStoppedCause: null,
  }
}

export function resolveDataDir(env: { readonly [key: string]: string | undefined } = process.env): string {
  const override = env['AGY_MODPACK_DATA_DIR']?.trim()
  if (override !== undefined && override !== '') return override
  const pluginData = env['PLUGIN_DATA']?.trim()
  if (pluginData !== undefined && pluginData !== '') return pluginData
  const home = env['HOME']?.trim() || os.homedir()
  return path.join(home, '.gemini', 'antigravity-cli', 'plugin_data', PLUGIN)
}

export function keyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 32)
}

export async function atomicWriteText(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8' })
    await fs.rename(tmpPath, filePath)
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined)
    throw error
  }
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await atomicWriteText(filePath, JSON.stringify(value, null, 2) + '\n')
}

export async function readJsonFile(filePath: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function isEexist(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST'
}

const LOCK_TIMEOUT_MS = 2_000
const STALE_LOCK_MS = 10_000

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

export async function withFileLock<T>(lockPath: string, work: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600)
      await handle.writeFile(String(process.pid), 'utf8').catch(() => undefined)
      await handle.close()
      break
    } catch (error) {
      if (!isEexist(error)) throw error
      const stat = await fs.stat(lockPath).catch(() => null)
      if (stat !== null && Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
        await fs.unlink(lockPath).catch(() => undefined)
        continue
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for file lock ${lockPath}`)
      await sleepMs(20 + Math.floor(Math.random() * 25))
    }
  }
  try {
    return await work()
  } finally {
    await fs.unlink(lockPath).catch(() => undefined)
  }
}

export type VersionedEntry = { readonly value: unknown; readonly version: number }

const StoredEnvelope = v.object({
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  value: v.unknown(),
})

/**
 * File-backed compare-and-set store for Decision memory.
 * Uses exclusive lockfiles + atomic temp/rename and monotonic version numbers.
 */
export class VersionedFileStore {
  readonly #dir: string

  constructor(dataDir: string) {
    this.#dir = path.join(dataDir, 'decision-memory')
  }

  #fileFor(key: string): string {
    return path.join(this.#dir, `${keyHash(key)}.json`)
  }

  async get(key: string): Promise<VersionedEntry> {
    const raw = await readJsonFile(this.#fileFor(key))
    if (raw === undefined) return { value: undefined, version: 0 }
    const parsed = v.safeParse(StoredEnvelope, raw)
    if (!parsed.success) throw new Error('corrupt versioned store envelope')
    return { value: parsed.output.value, version: parsed.output.version }
  }

  async set(key: string, value: unknown, ifVersion: number): Promise<boolean> {
    const filePath = this.#fileFor(key)
    const lockPath = `${filePath}.lock`
    return withFileLock(lockPath, async () => {
      const current = await this.get(key)
      if (current.version !== ifVersion) return false
      await atomicWriteJson(filePath, { version: ifVersion + 1, value })
      return true
    })
  }
}

export async function loadRawConfig(dataDir: string): Promise<Record<string, unknown>> {
  const filePath = path.join(dataDir, 'config.json')
  try {
    const raw = await readJsonFile(filePath)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
    return Object.fromEntries(Object.entries(raw))
  } catch {
    return {}
  }
}

export async function loadParsedConfig(dataDir: string): Promise<ParseResult> {
  return parse(await loadRawConfig(dataDir))
}

export async function saveConfigValue(dataDir: string, key: string, value: unknown): Promise<{ readonly ok: true; readonly parsed: ParseResult } | { readonly ok: false; readonly reason: string }> {
  const filePath = path.join(dataDir, 'config.json')
  const lockPath = `${filePath}.lock`
  return withFileLock(lockPath, async () => {
    const current = await loadRawConfig(dataDir)
    const error = refusal(current, key, value)
    if (error !== undefined) return { ok: false, reason: error }
    const next = { ...current, [key]: value }
    await atomicWriteJson(filePath, next)
    return { ok: true, parsed: parse(next) }
  })
}

export async function resetConfig(dataDir: string, key?: string): Promise<{ readonly ok: true; readonly parsed: ParseResult } | { readonly ok: false; readonly reason: string }> {
  const filePath = path.join(dataDir, 'config.json')
  const lockPath = `${filePath}.lock`
  return withFileLock(lockPath, async () => {
    if (key === undefined) {
      await atomicWriteJson(filePath, {})
      return { ok: true, parsed: parse({}) }
    }
    const current = await loadRawConfig(dataDir)
    const check = refusal(current, key, parse({}).raw[key as keyof ParseResult['raw']])
    if (check !== undefined && !Object.hasOwn(parse({}).raw, key)) return { ok: false, reason: check }
    if (!Object.hasOwn(parse({}).raw, key)) return { ok: false, reason: `unknown config key ${JSON.stringify(key)}` }
    const next = Object.fromEntries(Object.entries(current).filter(([entryKey]) => entryKey !== key))
    await atomicWriteJson(filePath, next)
    return { ok: true, parsed: parse(next) }
  })
}

export async function loadReceipts(dataDir: string): Promise<Receipts> {
  const filePath = path.join(dataDir, 'receipts.json')
  try {
    const raw = await readJsonFile(filePath)
    return raw === undefined ? new Receipts() : Receipts.fromJSON(raw)
  } catch {
    return new Receipts()
  }
}

export async function saveReceipts(dataDir: string, receipts: Receipts): Promise<void> {
  const filePath = path.join(dataDir, 'receipts.json')
  await atomicWriteJson(filePath, receipts.toJSON())
}

export async function updateReceipts<T>(dataDir: string, updater: (receipts: Receipts) => T | Promise<T>): Promise<T> {
  const filePath = path.join(dataDir, 'receipts.json')
  return withFileLock(`${filePath}.lock`, async () => {
    const receipts = await loadReceipts(dataDir)
    const result = await updater(receipts)
    await atomicWriteJson(filePath, receipts.toJSON())
    return result
  })
}

export function stateFilePath(dataDir: string, conversationId: string): string {
  const id = conversationId.trim() === '' ? 'default' : conversationId
  return path.join(dataDir, 'state', `${keyHash(id)}.json`)
}

export async function loadConversationState(dataDir: string, conversationId: string): Promise<ConversationState> {
  const filePath = stateFilePath(dataDir, conversationId)
  try {
    const raw = await readJsonFile(filePath)
    if (raw === undefined) return emptyConversationState()
    const parsed = v.safeParse(ConversationStateSchema, raw)
    return parsed.success ? parsed.output : emptyConversationState()
  } catch {
    return emptyConversationState()
  }
}

export async function saveConversationState(dataDir: string, conversationId: string, state: ConversationState): Promise<void> {
  await atomicWriteJson(stateFilePath(dataDir, conversationId), state)
}

export async function updateConversationState<T>(
  dataDir: string,
  conversationId: string,
  updater: (state: ConversationState) => T | Promise<T>,
): Promise<T> {
  const filePath = stateFilePath(dataDir, conversationId)
  return withFileLock(`${filePath}.lock`, async () => {
    const state = await loadConversationState(dataDir, conversationId)
    const result = await updater(state)
    await atomicWriteJson(filePath, state)
    return result
  })
}

export function reviewRunFilePath(dataDir: string, runId: string): string {
  return path.join(dataDir, 'reviews', `${keyHash(runId)}.json`)
}

export async function withReviewRunLock<T>(dataDir: string, runId: string, work: () => Promise<T>): Promise<T> {
  const filePath = reviewRunFilePath(dataDir, runId)
  return withFileLock(`${filePath}.lock`, work)
}
