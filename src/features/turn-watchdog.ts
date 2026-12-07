import * as path from 'node:path'
import type { ModpackConfig } from '../core/config'
import { spawnDetachedNode } from '../core/host'
import { updateConversationState, type ConversationState, type PendingStep } from '../core/store'
import { readTranscript } from '../core/transcript'
import { isSyncWorkers, readTargetContent, workerScriptPath, type FeatureContext } from './shared'
import {
  advisory,
  Cadence,
  MAX_FAILURES,
  NoteGuard,
  readAnswer,
  reviewPrompt,
  reviewText,
  watchdogPrompt,
  type Guidance,
  type Note,
  type Row,
  type TurnReason,
} from './turn-watchdog.lib'

const GUIDANCE_MAX_BYTES = 16_000
const GUIDANCE_CANDIDATES: readonly string[] = ['AGENTS.md', '.agents/rules/AGENTS.md']

async function loadGuidance(ctx: FeatureContext): Promise<readonly Guidance[]> {
  const out: Guidance[] = []
  for (const rel of GUIDANCE_CANDIDATES) {
    const content = await readTargetContent(path.join(ctx.workspaceRoot, rel), ctx.host, GUIDANCE_MAX_BYTES)
    if (content !== null && content.trim() !== '') {
      out.push({ path: rel, content })
    }
  }
  return out
}

function makeCadence(config: ModpackConfig, state: ConversationState): Cadence {
  const cfg = config.turn_watchdog
  const interval = cfg.enabled ? cfg.interval : state.watchdog.interval
  const immuneTurns = cfg.enabled ? cfg.immuneTurns : state.watchdog.immuneTurns
  return new Cadence(interval, immuneTurns, {
    counted: state.watchdog.counted,
    sinceBlocker: state.watchdog.sinceBlocker,
    blocker: state.watchdog.blocker,
    isInterrupted: state.watchdog.isInterrupted,
  })
}

export function preInvocationWatchdog(state: ConversationState, config: ModpackConfig): void {
  if (!config.turn_watchdog.enabled) return
  if (state.watchdog.blocker !== 'sent') return
  const cadence = makeCadence(config, state)
  cadence.blockerEntered()
  const next = cadence.serialize()
  state.watchdog = {
    ...state.watchdog,
    ...next,
  }
}

export async function onTurnEndWatchdog(
  ctx: FeatureContext,
  state: ConversationState,
  reason: TurnReason,
): Promise<boolean> {
  if (!ctx.config.turn_watchdog.enabled) return false
  const cfg = ctx.config.turn_watchdog
  if (state.watchdog.halted) return false
  if (ctx.router === null || ctx.router.key(cfg.route) === null) {
    ctx.note('turn_watchdog', `no key set for ${cfg.route}`)
    return false
  }

  const cadence = makeCadence(ctx.config, state)
  const isDue = cadence.mainTurn(reason)
  const serialized = cadence.serialize()
  state.watchdog = {
    ...state.watchdog,
    interval: cfg.interval,
    immuneTurns: cfg.immuneTurns,
    ...serialized,
  }
  if (!isDue) return false

  if (isSyncWorkers(ctx.envSource)) {
    await runWatchdogReview(ctx, state)
    return true
  }

  spawnDetachedNode(
    workerScriptPath(ctx.pluginDir),
    [],
    JSON.stringify({
      kind: 'watchdog',
      dataDir: ctx.dataDir,
      pluginDir: ctx.pluginDir,
      conversationId: ctx.conversationId,
      workspaceRoot: ctx.workspaceRoot,
      transcriptPath: ctx.transcriptPath,
    }),
    { AGY_MODPACK_DATA_DIR: ctx.dataDir },
  )
  return true
}

export async function runWatchdogReview(
  ctx: FeatureContext,
  inMemoryState?: ConversationState,
): Promise<void> {
  if (!ctx.config.turn_watchdog.enabled || ctx.router === null) return
  const cfg = ctx.config.turn_watchdog
  const entries = await readTranscript(ctx.transcriptPath)
  const rows: Row[] = entries.map((entry) => ({
    role: entry.role,
    text: entry.text,
    toolUses: entry.toolUses,
  }))
  const review = reviewText(rows)
  if (review.trim() === '') return

  const guidance = await loadGuidance(ctx)
  const prompt = reviewPrompt(review, guidance)
  const system = watchdogPrompt(cfg.maxNotes)
  const completion = await ctx.router.complete((url, init) => ctx.host.http.fetch(url, init), cfg.route, {
    system,
    prompt,
    maxTokens: 1024,
  })

  const applyOutcome = (target: ConversationState): void => {
    if (completion.kind === 'failed') {
      const failures = target.watchdog.failures + 1
      const halted = failures >= MAX_FAILURES
      target.watchdog = { ...target.watchdog, failures, halted }
      ctx.fail('turn_watchdog', completion.reason)
      return
    }
    const parsed = readAnswer(completion.text)
    if (parsed.kind === 'malformed') {
      const failures = target.watchdog.failures + 1
      const halted = failures >= MAX_FAILURES
      target.watchdog = { ...target.watchdog, failures, halted }
      ctx.fail('turn_watchdog', parsed.reason)
      return
    }

    const guard = new NoteGuard(target.watchdog.seen)
    const admitted = guard.admit(parsed.notes, cfg.minSeverity, cfg.maxNotes)
    const cadence = makeCadence(ctx.config, target)

    const blockerNotes: Note[] = []
    const rowNotes: Note[] = []
    const toastNotes: Note[] = []

    for (const note of admitted) {
      const channel = cadence.channel(note.severity)
      if (channel === 'prompt') blockerNotes.push(note)
      else if (channel === 'row') rowNotes.push(note)
      else toastNotes.push(note)
    }

    const stepsToAdd: PendingStep[] = []
    if (blockerNotes.length > 0) {
      cadence.blockerSent()
      stepsToAdd.push({
        systemMessage: advisory(blockerNotes),
        userMarkdown: blockerNotes.map((n) => `Turn watchdog [${n.severity}]: ${n.note}`).join('\n'),
      })
    }
    if (rowNotes.length > 0) {
      stepsToAdd.push({
        systemMessage: advisory(rowNotes),
        userMarkdown: rowNotes.map((n) => `Turn watchdog [${n.severity}]: ${n.note}`).join('\n'),
      })
    }
    if (toastNotes.length > 0) {
      stepsToAdd.push({
        systemMessage: '',
        userMarkdown: toastNotes.map((n) => `Turn watchdog [${n.severity}]: ${n.note}`).join('\n'),
      })
    }

    target.pendingSteps.push(...stepsToAdd)
    target.watchdog = {
      ...target.watchdog,
      ...cadence.serialize(),
      seen: guard.serialize(),
      failures: 0,
      halted: false,
    }
    ctx.note(
      'turn_watchdog',
      admitted.length === 0 ? 'clean' : `${admitted.length} note(s) queued`,
    )
  }

  if (inMemoryState !== undefined) {
    applyOutcome(inMemoryState)
    await ctx.flushReceipts()
    return
  }

  await updateConversationState(ctx.dataDir, ctx.conversationId, (latest) => {
    applyOutcome(latest)
  })
  await ctx.flushReceipts()
}
