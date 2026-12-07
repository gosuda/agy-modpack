import * as path from 'node:path'
import type { ModpackConfig, ParseResult } from '../core/config'
import type { DiagramHost } from '../core/diagram'
import type { FeatureId } from '../core/features'
import { NODE_HOST, type ClockHost, type RuntimeHost } from '../core/host'
import { judgeFor, loopbackJudgeOrigin, type JudgeClient, type JudgeHost } from '../core/judge'
import { PROCESS_ENV, readEnvKeys, type EnvKeys, type EnvSource } from '../core/key-variable'
import { Outbound } from '../core/outbound'
import type { Receipts } from '../core/receipts'
import { loopbackRouteOverrides, routerFor, type Router } from '../core/routes'
import { rulesFor, type RuleBook, type RuleHost } from '../core/rules'
import { buildEnvKeys } from '../core/status'
import { loadParsedConfig, loadReceipts, resolveDataDir, updateReceipts } from '../core/store'

export type ReceiptOp =
  | { readonly kind: 'note'; readonly id: FeatureId; readonly text: string }
  | { readonly kind: 'failed'; readonly id: FeatureId; readonly error: unknown }
  | { readonly kind: 'fellBack'; readonly id: FeatureId; readonly note: string }

export type ContextInit = {
  readonly dataDir?: string | undefined
  readonly pluginDir?: string | undefined
  readonly conversationId?: string | undefined
  readonly workspaceRoot?: string | undefined
  readonly artifactDir?: string | undefined
  readonly modelName?: string | undefined
  readonly transcriptPath?: string | undefined
  readonly initialStopCause?: string | null | undefined
  readonly onStopCause?: ((cause: string) => void) | undefined
  readonly envSource?: EnvSource | undefined
  readonly host?: RuntimeHost | undefined
}

export type FeatureContext = {
  readonly dataDir: string
  readonly pluginDir: string
  readonly conversationId: string
  readonly workspaceRoot: string
  readonly artifactDir: string
  readonly modelName: string
  readonly transcriptPath: string
  readonly parsed: ParseResult
  readonly config: ModpackConfig
  readonly envSource: EnvSource
  readonly envKeys: EnvKeys
  readonly outbound: Outbound
  readonly host: RuntimeHost
  readonly receipts: Receipts
  readonly judgeHost: JudgeHost
  readonly ruleHost: RuleHost
  readonly diagramHost: DiagramHost
  readonly judge: JudgeClient | null
  readonly router: Router | null
  readonly ruleBook: RuleBook | null
  note(id: FeatureId, text: string): void
  fail(id: FeatureId, error: unknown): void
  fallBack(id: FeatureId, text: string): void
  stopCause(): string | null
  flushReceipts(): Promise<void>
}

export const DEFAULT_READ_CAP: number = 1024 * 1024

export async function createFeatureContext(init: ContextInit = {}): Promise<FeatureContext> {
  const envSource = init.envSource ?? PROCESS_ENV
  const host = init.host ?? NODE_HOST
  const dataDir = init.dataDir ?? resolveDataDir(process.env)
  const pluginRootEnv = envSource.get('PLUGIN_ROOT')?.trim()
  const pluginDir =
    init.pluginDir ??
    (pluginRootEnv !== undefined && pluginRootEnv !== ''
      ? pluginRootEnv
      : path.resolve(path.dirname(process.argv[1] ?? process.cwd()), '..'))
  const workspaceRoot = init.workspaceRoot ?? process.cwd()

  const [parsed, receipts] = await Promise.all([loadParsedConfig(dataDir), loadReceipts(dataDir)])
  const envKeys = buildEnvKeys(parsed)
  readEnvKeys(envSource, envKeys)
  const outbound = new Outbound({}, envKeys)
  const ops: ReceiptOp[] = []

  const track = {
    note(id: FeatureId, text: string): void {
      receipts.note(id, text)
      ops.push({ kind: 'note', id, text })
    },
    failed(id: FeatureId, error: unknown): void {
      receipts.failed(id, error)
      ops.push({ kind: 'failed', id, error })
    },
    fellBack(id: FeatureId, noteText: string): void {
      receipts.fellBack(id, noteText)
      ops.push({ kind: 'fellBack', id, note: noteText })
    },
  }

  let latestStopCause: string | null = init.initialStopCause ?? null
  const judge = judgeFor(
    parsed.config,
    envKeys,
    outbound,
    receipts,
    latestStopCause,
    (cause) => {
      latestStopCause = cause
      init.onStopCause?.(cause)
    },
    loopbackJudgeOrigin(envSource),
  )
  const router = routerFor(parsed.config, outbound, envKeys, loopbackRouteOverrides(envSource))
  const ruleBook = rulesFor(parsed.config, receipts)

  return {
    dataDir,
    pluginDir,
    conversationId: init.conversationId ?? 'default',
    workspaceRoot,
    artifactDir: init.artifactDir ?? '',
    modelName: init.modelName ?? '',
    transcriptPath: init.transcriptPath ?? '',
    parsed,
    config: parsed.config,
    envSource,
    envKeys,
    outbound,
    host,
    receipts,
    judgeHost: { http: host.http, clock: { now: host.clock.now }, env: envSource },
    ruleHost: { fs: host.fs, env: envSource, root: workspaceRoot },
    diagramHost: { process: host.process, cwd: workspaceRoot },
    judge,
    router,
    ruleBook,
    note(id: FeatureId, text: string): void {
      track.note(id, text)
    },
    fail(id: FeatureId, error: unknown): void {
      track.failed(id, error)
    },
    fallBack(id: FeatureId, text: string): void {
      track.fellBack(id, text)
    },
    stopCause(): string | null {
      return judge?.stopCause ?? latestStopCause
    },
    async flushReceipts(): Promise<void> {
      if (ops.length === 0) return
      const pending = ops.splice(0, ops.length)
      await updateReceipts(dataDir, (current) => {
        for (const op of pending) {
          switch (op.kind) {
            case 'note':
              current.note(op.id, op.text)
              break
            case 'failed':
              current.failed(op.id, op.error)
              break
            case 'fellBack':
              current.fellBack(op.id, op.note)
              break
          }
        }
      })
    },
  }
}

export async function holdFor<T>(
  work: Promise<T>,
  holdMs: number,
  clock: ClockHost,
): Promise<{ readonly kind: 'done'; readonly value: T } | { readonly kind: 'late' }> {
  const controller = new AbortController()
  try {
    return await Promise.race([
      work.then((value) => ({ kind: 'done' as const, value })),
      clock.sleep(holdMs, { signal: controller.signal }).then(() => ({ kind: 'late' as const })),
    ])
  } finally {
    controller.abort()
  }
}

export async function readTargetContent(
  filePath: string,
  host: RuntimeHost,
  maxBytes: number = DEFAULT_READ_CAP,
): Promise<string | null> {
  try {
    const stat = await host.fs.stat(filePath)
    if (stat.kind !== 'file' || stat.size > maxBytes) return null
    return await host.fs.read(filePath)
  } catch {
    return null
  }
}

export function resolvePathFromRoot(filePath: string, workspaceRoot: string): string {
  return path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(workspaceRoot, filePath)
}

export function workerScriptPath(pluginDir: string): string {
  return path.join(pluginDir, 'dist', 'worker.mjs')
}

export function isSyncWorkers(envSource: EnvSource): boolean {
  return envSource.get('AGY_MODPACK_SYNC_WORKERS') === '1'
}

export async function readStdinText(): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of process.stdin) {
    if (typeof chunk === 'string') {
      chunks.push(new TextEncoder().encode(chunk))
    } else if (chunk instanceof Uint8Array) {
      chunks.push(chunk)
    }
  }
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0)
  const combined = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    combined.set(part, offset)
    offset += part.byteLength
  }
  return new TextDecoder().decode(combined)
}
