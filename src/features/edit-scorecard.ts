import { review } from '../core/judge'
import type { ConversationState } from '../core/store'
import { computeAfterEdit, extractEditChange, extractTargetPath, isBookkeepingPath, isEditTool, type HookToolCall } from '../core/tools'
import { callKey, card, HOLD_MS, isAdvice, Overrides, skipLine, TurnChanges, type Label } from './edit-scorecard.lib'
import { holdFor, readTargetContent, resolvePathFromRoot, type FeatureContext } from './shared'

export type EditGateDecision = {
  readonly decision: 'deny'
  readonly reason: string
}

export async function preToolEditScorecard(
  ctx: FeatureContext,
  call: HookToolCall,
  state: ConversationState,
): Promise<EditGateDecision | null> {
  if (!ctx.config.edit_scorecard.enabled || ctx.config.edit_scorecard.cadence !== 'each-edit' || ctx.judge === null) {
    return null
  }
  if (!isEditTool(call.name)) return null
  const rawPath = extractTargetPath(call.args)
  if (rawPath === null) return null
  const absPath = resolvePathFromRoot(rawPath, ctx.workspaceRoot)
  if (isBookkeepingPath(absPath, ctx.artifactDir)) return null

  const key = callKey(call.name, call.args)
  const overrides = new Overrides(state.editOverrides)
  if (overrides.take(key)) {
    state.editOverrides = overrides.values()
    ctx.note('edit_scorecard', `repeated edit allowed unchanged (${rawPath})`)
    return null
  }

  const change = extractEditChange(call)
  if (change === null || change.text.trim() === '') return null

  const current = change.isWhole ? null : await readTargetContent(absPath, ctx.host)
  const computed = computeAfterEdit(current, call)
  const textForReview = computed.kind === 'known' ? computed.content : change.text
  const request = state.lastUserInput ?? undefined

  const reviewPromise = review(ctx.judgeHost, ctx.judge, {
    route: 'write',
    file: rawPath,
    text: textForReview,
    ...(request === undefined || request === '' ? {} : { request }),
  })

  const held = await holdFor(reviewPromise, HOLD_MS, ctx.host.clock)
  if (held.kind === 'late') {
    const label: Label = { feature: 'Edit scorecard', target: rawPath, when: { kind: 'late' } }
    ctx.note('edit_scorecard', `timed out after ${HOLD_MS}ms waiting on ${rawPath}`)
    state.pendingSteps.push({
      systemMessage: '',
      userMarkdown: skipLine(label, `timed out after ${HOLD_MS / 1000}s; edit allowed`),
    })
    return null
  }

  const result = held.value
  const label: Label = { feature: 'Edit scorecard', target: rawPath, when: { kind: 'in-time' } }
  if (result.kind === 'skipped') {
    ctx.note('edit_scorecard', result.reason)
    state.pendingSteps.push({ systemMessage: '', userMarkdown: skipLine(label, result.reason) })
    return null
  }

  ctx.note('edit_scorecard', `${rawPath}: ${result.verdict} @${result.risk.toFixed(2)}`)
  if (result.verdict === 'FAIL') {
    overrides.add(key)
    state.editOverrides = overrides.values()
    const refusedLabel: Label = { feature: 'Edit scorecard', target: rawPath, when: { kind: 'refused' } }
    return { decision: 'deny', reason: card(refusedLabel, result) }
  }

  const rendered = card(label, result)
  state.pendingSteps.push({
    systemMessage: isAdvice(result.verdict) ? rendered : '',
    userMarkdown: rendered,
  })
  return null
}

export async function postToolEditScorecard(
  ctx: FeatureContext,
  call: HookToolCall,
  state: ConversationState,
): Promise<void> {
  if (!ctx.config.edit_scorecard.enabled || ctx.config.edit_scorecard.cadence !== 'turn-end') return
  if (!isEditTool(call.name)) return
  const change = extractEditChange(call)
  if (change === null) return
  const absPath = resolvePathFromRoot(change.file, ctx.workspaceRoot)
  if (isBookkeepingPath(absPath, ctx.artifactDir)) return

  const afterDisk = await readTargetContent(absPath, ctx.host)
  const changes = new TurnChanges(state.editTurnChanges)
  changes.add(afterDisk === null ? change : { file: change.file, text: afterDisk, isWhole: true })
  state.editTurnChanges = changes.serialize()
}

export type TurnEndFlushResult = {
  readonly blockedReasons: readonly string[]
  readonly advisorySteps: readonly { readonly systemMessage: string; readonly userMarkdown: string }[]
}

export async function flushTurnEndEdits(
  ctx: FeatureContext,
  state: ConversationState,
): Promise<TurnEndFlushResult> {
  if (!ctx.config.edit_scorecard.enabled || ctx.config.edit_scorecard.cadence !== 'turn-end' || ctx.judge === null) {
    return { blockedReasons: [], advisorySteps: [] }
  }
  const judge = ctx.judge
  const tracker = new TurnChanges(state.editTurnChanges)
  const files = tracker.takeAll()
  state.editTurnChanges = []
  if (files.length === 0) return { blockedReasons: [], advisorySteps: [] }

  const request = state.lastUserInput ?? undefined
  const blockedReasons: string[] = []
  const advisorySteps: { readonly systemMessage: string; readonly userMarkdown: string }[] = []

  const evaluated = await Promise.all(
    files.map(async (item) => {
      const label: Label = { feature: 'Edit scorecard', target: item.file, when: { kind: 'turn-end', edits: item.edits } }
      const result = await review(ctx.judgeHost, judge, {
        route: 'write',
        file: item.file,
        text: item.text,
        ...(request === undefined || request === '' ? {} : { request }),
      })
      return { item, label, result }
    }),
  )

  for (const { item, label, result } of evaluated) {
    if (result.kind === 'skipped') {
      ctx.note('edit_scorecard', result.reason)
      advisorySteps.push({ systemMessage: '', userMarkdown: skipLine(label, result.reason) })
      continue
    }
    ctx.note('edit_scorecard', `${item.file}: ${result.verdict} @${result.risk.toFixed(2)}`)
    const rendered = card(label, result)
    if (result.verdict === 'FAIL') {
      blockedReasons.push(rendered)
    } else {
      advisorySteps.push({
        systemMessage: isAdvice(result.verdict) ? rendered : '',
        userMarkdown: rendered,
      })
    }
  }
  return { blockedReasons, advisorySteps }
}
