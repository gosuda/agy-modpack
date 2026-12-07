import * as path from 'node:path'
import * as v from '../vendor/valibot/index.mjs'
import { isAllOff } from './core/config'
import { PROCESS_ENV } from './core/key-variable'
import {
  emptyConversationState,
  loadConversationState,
  loadParsedConfig,
  resolveDataDir,
  updateConversationState,
  type ConversationState,
  type PendingStep,
} from './core/store'
import { readTranscript, unwrapUserRequest, type TranscriptEntry } from './core/transcript'
import type { HookToolCall } from './core/tools'
import { dispatchDecisionExtraction, sessionDecisionMemory } from './features/decision-memory'
import { preToolDiagramCheck } from './features/diagram-check'
import { postInvocationDiagrams, postToolDiagrams, preToolDiagrams, sessionDiagramsSteering } from './features/diagrams'
import { flushTurnEndEdits, postToolEditScorecard, preToolEditScorecard } from './features/edit-scorecard'
import { postInvocationJudgedRules, postToolJudgedRules } from './features/judged-rules'
import { postToolLoopGuard, preToolLoopGuard } from './features/loop-guard'
import { sessionModelTuning } from './features/model-tuning'
import { preToolPlanScorecard } from './features/plan-scorecard'
import { createFeatureContext, readStdinText, type FeatureContext } from './features/shared'
import { runStopGate } from './features/stop-gate'
import { postInvocationStreamRules, postToolStreamRules, preToolStreamRules } from './features/stream-rules'
import { onTurnEndWatchdog, preInvocationWatchdog } from './features/turn-watchdog'
import type { TurnReason } from './features/turn-watchdog.lib'

type InjectedSystemStep = {
  readonly systemMessage: {
    readonly systemMessage: string
    readonly metadata?: { readonly user_markdown: string }
  }
}

function toInjectSteps(steps: readonly PendingStep[]): readonly InjectedSystemStep[] {
  return steps.map((step) => ({
    systemMessage: {
      systemMessage: step.systemMessage,
      ...(step.userMarkdown !== undefined && step.userMarkdown !== ''
        ? { metadata: { user_markdown: step.userMarkdown } }
        : {}),
    },
  }))
}

const ToolCallSchema = v.object({
  id: v.optional(v.string()),
  name: v.string(),
  args: v.optional(v.record(v.string(), v.unknown())),
  arguments: v.optional(v.record(v.string(), v.unknown())),
})

const CommonPayload = v.looseObject({
  conversationId: v.optional(v.string()),
  workspacePaths: v.optional(v.array(v.string())),
  transcriptPath: v.optional(v.string()),
  artifactDirectoryPath: v.optional(v.string()),
  modelName: v.optional(v.string()),
  lastUserInput: v.optional(v.string()),
  hookEventName: v.optional(v.string()),
  cwd: v.optional(v.string()),
  error: v.optional(v.unknown()),
  terminationReason: v.optional(v.string()),
  toolCall: v.optional(ToolCallSchema),
})

type ParsedHookPayload = {
  readonly raw: Readonly<Record<string, unknown>>
  readonly conversationId: string
  readonly workspaceRoot: string
  readonly transcriptPath: string
  readonly artifactDir: string
  readonly modelName: string
  readonly userPrompt: string
  readonly hasToolError: boolean
  readonly terminationReason: string | undefined
  readonly toolCall: HookToolCall | null
}

function parsePayload(rawText: string): ParsedHookPayload | null {
  if (rawText.trim() === '') return null
  let json: unknown
  try {
    json = JSON.parse(rawText)
  } catch {
    return null
  }
  const parsed = v.safeParse(CommonPayload, json)
  if (!parsed.success) return null
  const out = parsed.output
  const workspaceRoot = out.workspacePaths?.[0]?.trim() || out.cwd?.trim() || process.cwd()
  const tc = out.toolCall
  const toolCall: HookToolCall | null =
    tc === undefined
      ? null
      : {
          ...(tc.id === undefined ? {} : { id: tc.id }),
          name: tc.name,
          args: tc.args ?? tc.arguments ?? {},
        }
  const err = out.error
  const hasToolError = err !== undefined && err !== null && err !== ''
  return {
    raw: out,
    conversationId: out.conversationId?.trim() || 'default',
    workspaceRoot,
    transcriptPath: out.transcriptPath?.trim() || '',
    artifactDir: out.artifactDirectoryPath?.trim() || '',
    modelName: out.modelName?.trim() || '',
    userPrompt: unwrapUserRequest(out.lastUserInput ?? ''),
    hasToolError,
    terminationReason: out.terminationReason,
    toolCall,
  }
}

async function makeContext(payload: ParsedHookPayload, dataDir: string, state: ConversationState): Promise<FeatureContext> {
  return createFeatureContext({
    dataDir,
    conversationId: payload.conversationId,
    workspaceRoot: payload.workspaceRoot,
    artifactDir: payload.artifactDir,
    modelName: payload.modelName,
    transcriptPath: payload.transcriptPath,
    initialStopCause: state.judgeStoppedCause,
    onStopCause: () => undefined,
    envSource: PROCESS_ENV,
  })
}

async function mergeState(
  ctx: FeatureContext,
  work: (state: ConversationState) => void | Promise<void>,
): Promise<void> {
  await updateConversationState(ctx.dataDir, ctx.conversationId, async (latest) => {
    await work(latest)
    const stopCause = ctx.stopCause()
    if (stopCause !== null) latest.judgeStoppedCause = stopCause
  })
}

async function handleSessionStart(payload: ParsedHookPayload, dataDir: string): Promise<Record<string, unknown>> {
  const initialState = await loadConversationState(dataDir, payload.conversationId)
  const ctx = await makeContext(payload, dataDir, initialState)
  const steps: PendingStep[] = []

  const tuning = sessionModelTuning(ctx)
  if (tuning !== null) steps.push(tuning)
  const steering = sessionDiagramsSteering(ctx)
  if (steering !== null) steps.push(steering)
  const memory = await sessionDecisionMemory(ctx)
  if (memory !== null) steps.push(memory)

  await ctx.flushReceipts()
  if (payload.userPrompt !== '' && initialState.lastUserInput === null) {
    await mergeState(ctx, (state) => {
      state.lastUserInput = payload.userPrompt
    })
  }
  return steps.length === 0 ? {} : { injectSteps: toInjectSteps(steps) }
}

async function handlePreInvocation(payload: ParsedHookPayload, dataDir: string): Promise<Record<string, unknown>> {
  const initial = await loadConversationState(dataDir, payload.conversationId)
  const ctx = await makeContext(payload, dataDir, initial)
  const drained: PendingStep[] = []

  await mergeState(ctx, (state) => {
    if (payload.userPrompt !== '' && payload.userPrompt !== state.lastUserInput) {
      state.lastUserInput = payload.userPrompt
      state.loopGuard = []
      state.diagramReadMermaid = ''
      state.diagramRedrawState = 'none'
      state.judgedTurn += 1
    }
    preInvocationWatchdog(state, ctx.config)
    if (state.pendingSteps.length > 0) {
      drained.push(...state.pendingSteps)
      state.pendingSteps = []
    }
  })

  await ctx.flushReceipts()
  return drained.length === 0 ? {} : { injectSteps: toInjectSteps(drained) }
}

async function handlePreToolUse(payload: ParsedHookPayload, dataDir: string): Promise<Record<string, unknown>> {
  if (payload.toolCall === null) return {}
  const call = payload.toolCall
  const snapshot = await loadConversationState(dataDir, payload.conversationId)
  const ctx = await makeContext(payload, dataDir, snapshot)

  // Fast pure/local gates first under lock so loop_guard + stream_rules are serialized cleanly.
  const localBlock = await updateConversationState(dataDir, payload.conversationId, async (state) => {
    const loopBlocked = preToolLoopGuard(state, call, ctx.config)
    if (loopBlocked !== null) return loopBlocked
    const streamBlocked = await preToolStreamRules(ctx, call, state)
    if (streamBlocked !== null) return streamBlocked
    const diagramBlocked = await preToolDiagrams(ctx, call)
    if (diagramBlocked !== null) return diagramBlocked
    return null
  })
  if (localBlock !== null) {
    await ctx.flushReceipts()
    return localBlock
  }

  const dcheckBlocked = await preToolDiagramCheck(ctx, call)
  if (dcheckBlocked !== null) {
    await ctx.flushReceipts()
    return dcheckBlocked
  }

  // Judge-backed PreToolUse gates run outside lock and merge only their own deltas afterwards.
  const workingCopy: ConversationState = structuredClone(snapshot)
  const beforeOverrideCount = workingCopy.editOverrides.join('\0')
  const beforePendingCount = workingCopy.pendingSteps.length

  const editBlocked = await preToolEditScorecard(ctx, call, workingCopy)
  const planBlocked = editBlocked === null ? await preToolPlanScorecard(ctx, call, workingCopy) : null

  const newPending = workingCopy.pendingSteps.slice(beforePendingCount)
  const overridesChanged = workingCopy.editOverrides.join('\0') !== beforeOverrideCount
  const stopCause = ctx.stopCause()
  if (newPending.length > 0 || overridesChanged || stopCause !== snapshot.judgeStoppedCause) {
    await mergeState(ctx, (latest) => {
      if (newPending.length > 0) latest.pendingSteps.push(...newPending)
      if (overridesChanged) latest.editOverrides = workingCopy.editOverrides
    })
  }
  await ctx.flushReceipts()
  return editBlocked ?? planBlocked ?? {}
}

async function handlePostToolUse(payload: ParsedHookPayload, dataDir: string): Promise<Record<string, unknown>> {
  if (payload.toolCall === null) return {}
  const call = payload.toolCall
  const snapshot = await loadConversationState(dataDir, payload.conversationId)
  const ctx = await makeContext(payload, dataDir, snapshot)

  const workingCopy: ConversationState = structuredClone(snapshot)
  const beforePendingCount = workingCopy.pendingSteps.length
  const beforeJudgedWarned = JSON.stringify(workingCopy.judgedWarnedAt)

  await mergeState(ctx, async (state) => {
    postToolLoopGuard(state, call, ctx.config, payload.hasToolError)
    if (!payload.hasToolError) {
      await postToolDiagrams(ctx, call, state)
      await postToolStreamRules(ctx, call, state)
      await postToolEditScorecard(ctx, call, state)
    }
  })

  if (!payload.hasToolError) {
    await postToolJudgedRules(ctx, call, workingCopy)
    const newPending = workingCopy.pendingSteps.slice(beforePendingCount)
    const judgedChanged = JSON.stringify(workingCopy.judgedWarnedAt) !== beforeJudgedWarned
    if (newPending.length > 0 || judgedChanged || ctx.stopCause() !== snapshot.judgeStoppedCause) {
      await mergeState(ctx, (latest) => {
        if (newPending.length > 0) latest.pendingSteps.push(...newPending)
        if (judgedChanged) {
          latest.judgedTurn = workingCopy.judgedTurn
          latest.judgedWarnedAt = workingCopy.judgedWarnedAt
        }
      })
    }
  }
  await ctx.flushReceipts()
  return {}
}

async function handlePostInvocation(payload: ParsedHookPayload, dataDir: string): Promise<Record<string, unknown>> {
  const entries = await readTranscript(payload.transcriptPath)
  const snapshot = await loadConversationState(dataDir, payload.conversationId)
  const ctx = await makeContext(payload, dataDir, snapshot)

  const newEntries: readonly TranscriptEntry[] = entries.filter(
    (entry) => entry.type === 'PLANNER_RESPONSE' && entry.stepIndex > snapshot.lastProseStepIdx,
  )
  const maxStep = newEntries.reduce((max, entry) => Math.max(max, entry.stepIndex), snapshot.lastProseStepIdx)

  const workingCopy: ConversationState = structuredClone(snapshot)
  const streamRes = await postInvocationStreamRules(ctx, newEntries, workingCopy)
  const assistantTexts = newEntries.map((entry) => entry.text).filter((text) => text !== '')
  const diagramsRes = await postInvocationDiagrams(ctx, assistantTexts, workingCopy)
  const judgedSteps = await postInvocationJudgedRules(ctx, assistantTexts, workingCopy)

  const injectedSteps: PendingStep[] = [...streamRes.steps, ...diagramsRes.steps, ...judgedSteps]
  const forceContinue = streamRes.forceContinue || diagramsRes.forceContinue

  await mergeState(ctx, (latest) => {
    latest.lastProseStepIdx = Math.max(latest.lastProseStepIdx, maxStep)
    if (workingCopy.streamStep !== snapshot.streamStep) latest.streamStep = workingCopy.streamStep
    if (JSON.stringify(workingCopy.streamFired) !== JSON.stringify(snapshot.streamFired)) {
      latest.streamFired = workingCopy.streamFired
    }
    if (workingCopy.diagramRedrawState !== snapshot.diagramRedrawState) {
      latest.diagramRedrawState = workingCopy.diagramRedrawState
    }
    if (JSON.stringify(workingCopy.judgedWarnedAt) !== JSON.stringify(snapshot.judgedWarnedAt)) {
      latest.judgedTurn = workingCopy.judgedTurn
      latest.judgedWarnedAt = workingCopy.judgedWarnedAt
    }
  })

  await ctx.flushReceipts()
  if (injectedSteps.length === 0) return {}
  return {
    injectSteps: toInjectSteps(injectedSteps),
    ...(forceContinue ? { terminationBehavior: 'force_continue' } : {}),
  }
}

function watchdogReasonOf(terminationReason: string | undefined): TurnReason {
  if (terminationReason === 'USER_CANCELED') return 'aborted'
  if (terminationReason === undefined || terminationReason === 'NO_TOOL_CALL') return 'answer'
  return 'error'
}

async function handleStop(payload: ParsedHookPayload, dataDir: string): Promise<Record<string, unknown>> {
  const entries = await readTranscript(payload.transcriptPath)
  const snapshot = await loadConversationState(dataDir, payload.conversationId)
  const ctx = await makeContext(payload, dataDir, snapshot)

  const workingCopy: ConversationState = structuredClone(snapshot)
  const turnEndEdits = await flushTurnEndEdits(ctx, workingCopy)
  if (turnEndEdits.advisorySteps.length > 0) {
    await mergeState(ctx, (latest) => {
      latest.pendingSteps.push(...turnEndEdits.advisorySteps)
      latest.editTurnChanges = []
    })
  } else if (snapshot.editTurnChanges.length > 0) {
    await mergeState(ctx, (latest) => {
      latest.editTurnChanges = []
    })
  }
  if (turnEndEdits.blockedReasons.length > 0) {
    await ctx.flushReceipts()
    return {
      decision: 'continue',
      reason: turnEndEdits.blockedReasons.join('\n\n'),
    }
  }

  const stopGateResult = await runStopGate(ctx, payload.raw, entries)
  if (stopGateResult !== null && stopGateResult.decision === 'continue') {
    await mergeState(ctx, (latest) => {
      latest.lastProseStepIdx = entries.reduce((max, entry) => Math.max(max, entry.stepIndex), latest.lastProseStepIdx)
    })
    await onTurnEndWatchdog(ctx, workingCopy, 'refusal')
    await mergeState(ctx, (latest) => {
      latest.watchdog = workingCopy.watchdog
    })
    await ctx.flushReceipts()
    return {
      decision: 'continue',
      reason: stopGateResult.reason,
    }
  }

  const turnReason = watchdogReasonOf(payload.terminationReason)
  await onTurnEndWatchdog(ctx, workingCopy, turnReason)
  if (turnReason === 'answer') {
    const promptForExtract = payload.userPrompt || snapshot.lastUserInput || ''
    await dispatchDecisionExtraction(ctx, promptForExtract)
  }

  await mergeState(ctx, (latest) => {
    latest.watchdog = workingCopy.watchdog
    latest.pendingSteps.push(...workingCopy.pendingSteps.slice(snapshot.pendingSteps.length))
  })
  await ctx.flushReceipts()
  return {}
}

async function main(): Promise<void> {
  const event = process.argv[2]?.trim() ?? ''
  const dataDir = resolveDataDir(process.env)
  const parsedConfig = await loadParsedConfig(dataDir)
  if (isAllOff(parsedConfig.config)) {
    process.stdout.write('{}\n')
    return
  }

  const rawStdin = await readStdinText()
  const payload = parsePayload(rawStdin)
  if (payload === null) {
    process.stdout.write('{}\n')
    return
  }

  let output: Record<string, unknown> = {}
  switch (event) {
    case 'SessionStart':
      output = await handleSessionStart(payload, dataDir)
      break
    case 'PreInvocation':
      output = await handlePreInvocation(payload, dataDir)
      break
    case 'PreToolUse':
      output = await handlePreToolUse(payload, dataDir)
      break
    case 'PostToolUse':
      output = await handlePostToolUse(payload, dataDir)
      break
    case 'PostInvocation':
      output = await handlePostInvocation(payload, dataDir)
      break
    case 'Stop':
      output = await handleStop(payload, dataDir)
      break
    default:
      output = {}
      break
  }

  process.stdout.write(JSON.stringify(output) + '\n')
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error)
  process.stderr.write(`[agy-modpack hook] ${detail}\n`)
  process.stdout.write('{}\n')
})
