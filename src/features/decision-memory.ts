import { randomBytes } from 'node:crypto'
import * as path from 'node:path'
import { spawnDetachedNode } from '../core/host'
import { routerFor } from '../core/routes'
import { VersionedFileStore, type PendingStep } from '../core/store'
import { readTranscript } from '../core/transcript'
import {
  admitDeltas,
  appendDeltas,
  applyConsolidation,
  claim,
  clip,
  CONSOLIDATE_SYSTEM,
  consolidationInput,
  deleteDecision,
  EXTRACT_SYSTEM,
  extractionInput,
  isDue,
  listing,
  readCommand,
  readConsolidation,
  readMemory,
  sectionText,
  standingLine,
  storeKey,
  updateMemory,
  USAGE,
  withFailure,
  worthReading,
  type Row,
} from './decision-memory.lib'
import { isSyncWorkers, readTargetContent, workerScriptPath, type FeatureContext } from './shared'

const MAX_DOC_BYTES = 8_000
const DOC_CANDIDATES: readonly string[] = ['AGENTS.md', 'README.md', 'CLAUDE.md']

async function readProjectDocs(ctx: FeatureContext): Promise<string> {
  const sections: string[] = []
  for (const name of DOC_CANDIDATES) {
    const content = await readTargetContent(path.join(ctx.workspaceRoot, name), ctx.host, MAX_DOC_BYTES)
    if (content !== null && content.trim() !== '') {
      sections.push(`## ${name}\n${clip(content.trim(), MAX_DOC_BYTES)}`)
    }
  }
  return sections.join('\n\n')
}

function decisionRouter(ctx: FeatureContext) {
  return ctx.router ?? routerFor(ctx.config, ctx.outbound, ctx.envKeys)
}

export async function sessionDecisionMemory(ctx: FeatureContext): Promise<PendingStep | null> {
  if (!ctx.config.decision_memory.enabled) return null
  const cfg = ctx.config.decision_memory
  const store = new VersionedFileStore(ctx.dataDir)
  const key = storeKey(ctx.workspaceRoot)
  let rawEntry: { readonly value: unknown; readonly version: number }
  try {
    rawEntry = await store.get(key)
  } catch (error) {
    ctx.fail('decision_memory', error)
    return null
  }
  const stored = readMemory(rawEntry.value)
  if (stored.kind === 'unreadable') {
    ctx.fail('decision_memory', stored.reason)
    return null
  }

  const memory = stored.memory
  const section = sectionText(memory.decisions, cfg.injectionTokenLimit)
  const line = standingLine(memory, section)
  ctx.note('decision_memory', line)

  const now = await ctx.host.clock.now()
  if (memory.queue.length > 0 && isDue(memory, cfg.consolidateMinutes, now)) {
    if (isSyncWorkers(ctx.envSource)) {
      await runDecisionConsolidation(ctx)
    } else if (ctx.router?.key(cfg.route) !== null) {
      await dispatchWorkerJob(ctx, { kind: 'consolidate' }).catch(() => undefined)
    }
  }

  if (section === null) {
    return memory.decisions.length > 0 || memory.queue.length > 0 ? { systemMessage: '', userMarkdown: `Decision memory: ${line}` } : null
  }
  return {
    systemMessage: section.text,
    userMarkdown: `Decision memory: ${line}`,
  }
}

export type WorkerPayload =
  | {
      readonly kind: 'extract'
      readonly dataDir: string
      readonly pluginDir: string
      readonly conversationId: string
      readonly workspaceRoot: string
      readonly transcriptPath: string
      readonly prompt: string
    }
  | {
      readonly kind: 'consolidate'
      readonly dataDir: string
      readonly pluginDir: string
      readonly conversationId: string
      readonly workspaceRoot: string
    }
  | {
      readonly kind: 'watchdog'
      readonly dataDir: string
      readonly pluginDir: string
      readonly conversationId: string
      readonly workspaceRoot: string
      readonly transcriptPath: string
    }

async function dispatchWorkerJob(
  ctx: FeatureContext,
  job:
    | { readonly kind: 'extract'; readonly prompt: string }
    | { readonly kind: 'consolidate' },
): Promise<void> {
  const payload: WorkerPayload =
    job.kind === 'extract'
      ? {
          kind: 'extract',
          dataDir: ctx.dataDir,
          pluginDir: ctx.pluginDir,
          conversationId: ctx.conversationId,
          workspaceRoot: ctx.workspaceRoot,
          transcriptPath: ctx.transcriptPath,
          prompt: job.prompt,
        }
      : {
          kind: 'consolidate',
          dataDir: ctx.dataDir,
          pluginDir: ctx.pluginDir,
          conversationId: ctx.conversationId,
          workspaceRoot: ctx.workspaceRoot,
        }

  spawnDetachedNode(workerScriptPath(ctx.pluginDir), [], JSON.stringify(payload), {
    AGY_MODPACK_DATA_DIR: ctx.dataDir,
  })
}

export async function dispatchDecisionExtraction(
  ctx: FeatureContext,
  promptText: string,
): Promise<void> {
  if (!ctx.config.decision_memory.enabled) return
  const cfg = ctx.config.decision_memory
  if (!worthReading(promptText, cfg.minPromptLength)) return
  const router = decisionRouter(ctx)
  if (router === null || router.key(cfg.route) === null) return

  if (isSyncWorkers(ctx.envSource)) {
    await runDecisionExtraction(ctx, promptText)
    return
  }
  await dispatchWorkerJob(ctx, { kind: 'extract', prompt: promptText })
}

export async function runDecisionExtraction(ctx: FeatureContext, promptText: string): Promise<void> {
  if (!ctx.config.decision_memory.enabled) return
  const cfg = ctx.config.decision_memory
  const router = decisionRouter(ctx)
  if (router === null) return

  const entries = await readTranscript(ctx.transcriptPath)
  const rows: Row[] = entries
    .filter((entry) => entry.text.trim() !== '')
    .map((entry) => ({ role: entry.role, text: entry.text }))
  const prompt = extractionInput(promptText, rows)
  const completion = await router.complete((url, init) => ctx.host.http.fetch(url, init), cfg.route, {
    system: EXTRACT_SYSTEM,
    prompt,
    maxTokens: 2048,
  })
  if (completion.kind === 'failed') {
    ctx.fail('decision_memory', completion.reason)
    await ctx.flushReceipts()
    return
  }

  const now = await ctx.host.clock.now()
  const admitted = admitDeltas(completion.text, promptText, {
    session: ctx.conversationId,
    at: now,
    newId: () => randomBytes(8).toString('hex'),
  })
  if (admitted.deltas.length === 0) {
    ctx.note('decision_memory', admitted.refused > 0 ? `${admitted.refused} candidate delta(s) rejected` : 'no durable deltas found')
    await ctx.flushReceipts()
    return
  }

  const store = new VersionedFileStore(ctx.dataDir)
  const updated = await updateMemory(store, storeKey(ctx.workspaceRoot), (memory) => {
    const appended = appendDeltas(memory, admitted.deltas)
    return { kind: 'write', memory: appended.memory, result: appended }
  })

  if (updated.kind === 'unreadable') {
    ctx.fail('decision_memory', updated.reason)
    await ctx.flushReceipts()
    return
  }
  if (updated.kind === 'contended') {
    ctx.note('decision_memory', 'queue update contended; skipped')
    await ctx.flushReceipts()
    return
  }

  ctx.note('decision_memory', `queued ${admitted.deltas.length} delta(s)`)
  await ctx.flushReceipts()

  const latestMemory = (await store.get(storeKey(ctx.workspaceRoot))).value
  const parsedLatest = readMemory(latestMemory)
  if (parsedLatest.kind === 'read' && parsedLatest.memory.queue.length > 0 && isDue(parsedLatest.memory, cfg.consolidateMinutes, now)) {
    await runDecisionConsolidation(ctx)
  }
}

export async function runDecisionConsolidation(ctx: FeatureContext): Promise<void> {
  const cfg = ctx.config.decision_memory
  if (!cfg.enabled) return
  const router = decisionRouter(ctx)
  if (router === null) return

  const store = new VersionedFileStore(ctx.dataDir)
  const key = storeKey(ctx.workspaceRoot)
  const now = await ctx.host.clock.now()

  const claimed = await updateMemory(store, key, (memory) => {
    if (memory.queue.length === 0) return { kind: 'keep', result: null }
    return { kind: 'write', memory: claim(memory, now), result: memory }
  })
  if (claimed.kind !== 'done' || claimed.result === null) return

  const claimedSnapshot = claimed.result
  const queuedIds = new Set(claimedSnapshot.queue.map((delta) => delta.id))
  const docs = await readProjectDocs(ctx)
  const prompt = consolidationInput(claimedSnapshot, docs)

  const completion = await router.complete((url, init) => ctx.host.http.fetch(url, init), cfg.route, {
    system: CONSOLIDATE_SYSTEM,
    prompt,
    maxTokens: 4096,
  })

  const doneAt = await ctx.host.clock.now()
  if (completion.kind === 'failed') {
    await updateMemory(store, key, (memory) => ({
      kind: 'write',
      memory: withFailure(memory, doneAt, completion.reason),
      result: undefined,
    }))
    ctx.fail('decision_memory', completion.reason)
    await ctx.flushReceipts()
    return
  }

  const applied = await updateMemory(store, key, (memory) => {
    const consolidated = readConsolidation(completion.text, memory.decisions)
    if (consolidated.kind === 'refused') {
      return { kind: 'write', memory: withFailure(memory, doneAt, consolidated.reason), result: consolidated.reason }
    }
    const merged = applyConsolidation(memory, claimedSnapshot.decisions, consolidated.decisions, queuedIds)
    if (merged.kind === 'keep') {
      return { kind: 'write', memory: withFailure(memory, doneAt, merged.result), result: merged.result }
    }
    return { kind: 'write', memory: merged.memory, result: 'ok' }
  })

  if (applied.kind === 'done' && applied.result === 'ok') {
    ctx.note('decision_memory', 'consolidated decisions')
  } else if (applied.kind === 'done') {
    ctx.fail('decision_memory', applied.result)
  }
  await ctx.flushReceipts()
}

export type DecisionsToolResult = {
  readonly isError: boolean
  readonly text: string
}

export async function listDecisions(ctx: FeatureContext): Promise<DecisionsToolResult> {
  const cfg = ctx.config.decision_memory
  if (!cfg.enabled) {
    return { isError: true, text: 'decision_memory is off. Switch decision_memory=true via modpack_config first.' }
  }
  const store = new VersionedFileStore(ctx.dataDir)
  const key = storeKey(ctx.workspaceRoot)
  let raw: unknown
  try {
    raw = (await store.get(key)).value
  } catch (error) {
    return { isError: true, text: `decisions_list: ${String(error)}` }
  }
  const parsed = readMemory(raw)
  if (parsed.kind === 'unreadable') {
    return { isError: true, text: `decisions_list: stored memory unreadable (${parsed.reason})` }
  }
  const now = await ctx.host.clock.now()
  return {
    isError: false,
    text: listing(ctx.workspaceRoot, parsed.memory, cfg.consolidateMinutes, now),
  }
}

export async function deleteDecisionById(ctx: FeatureContext, rawCommand: string): Promise<DecisionsToolResult> {
  const cmd = readCommand(`delete ${rawCommand}`)
  if (cmd.kind !== 'delete') {
    return { isError: true, text: USAGE }
  }
  const store = new VersionedFileStore(ctx.dataDir)
  const updated = await updateMemory(store, storeKey(ctx.workspaceRoot), (memory) => deleteDecision(memory, cmd.id))
  if (updated.kind === 'unreadable') {
    return { isError: true, text: `decisions_delete: ${updated.reason}` }
  }
  if (updated.kind === 'contended') {
    return { isError: true, text: 'decisions_delete: memory updated concurrently, try again' }
  }
  switch (updated.result.kind) {
    case 'deleted':
      return { isError: false, text: `Deleted decision ${cmd.id}: ${updated.result.decision.statement}` }
    case 'missing':
      return { isError: true, text: `No decision with id ${cmd.id}. Run decisions_list first.` }
    case 'ambiguous':
      return { isError: true, text: `Decision id ${cmd.id} matched ${updated.result.count} items.` }
  }
}
