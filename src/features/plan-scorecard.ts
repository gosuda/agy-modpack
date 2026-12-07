import { review } from '../core/judge'
import type { ConversationState } from '../core/store'
import { isPlanExitTool, type HookToolCall } from '../core/tools'
import { callKey, card, isAdvice, Overrides, skipLine, type Label } from './edit-scorecard.lib'
import { planSource } from './plan-scorecard.lib'
import { readTargetContent, resolvePathFromRoot, type FeatureContext } from './shared'

export type PlanGateDecision = {
  readonly decision: 'deny'
  readonly reason: string
}

export async function preToolPlanScorecard(
  ctx: FeatureContext,
  call: HookToolCall,
  state: ConversationState,
): Promise<PlanGateDecision | null> {
  if (!ctx.config.plan_scorecard.enabled || !isPlanExitTool(call.name) || ctx.judge === null) {
    return null
  }
  const source = planSource(call.args)
  let targetLabel = ''
  let text = ''
  if (source.kind === 'text') {
    targetLabel = source.path
    text = source.text
  } else if (source.kind === 'file') {
    targetLabel = source.path
    const abs = resolvePathFromRoot(source.path, ctx.workspaceRoot)
    text = (await readTargetContent(abs, ctx.host)) ?? ''
    if (text.trim() === '') {
      ctx.note('plan_scorecard', `plan file unreadable: ${source.path}`)
      return null
    }
  } else {
    ctx.note('plan_scorecard', source.reason)
    return null
  }

  const key = callKey(call.name, call.args)
  const overrides = new Overrides(state.editOverrides)
  if (overrides.take(key)) {
    state.editOverrides = overrides.values()
    ctx.note('plan_scorecard', `repeated plan allowed unchanged (${targetLabel || 'plan'})`)
    return null
  }

  const label: Label = { feature: 'Plan scorecard', target: targetLabel, when: { kind: 'in-time' } }
  const result = await review(ctx.judgeHost, ctx.judge, { route: 'plan', text })
  if (result.kind === 'skipped') {
    const notice = skipLine(label, result.reason)
    ctx.note('plan_scorecard', result.reason)
    state.pendingSteps.push({ systemMessage: '', userMarkdown: notice })
    return null
  }

  ctx.note('plan_scorecard', `${result.verdict} @${result.risk.toFixed(2)}`)
  if (result.verdict === 'FAIL') {
    overrides.add(key)
    state.editOverrides = overrides.values()
    const refusedLabel: Label = { feature: 'Plan scorecard', target: targetLabel, when: { kind: 'refused' } }
    return { decision: 'deny', reason: card(refusedLabel, result) }
  }

  const rendered = card(label, result)
  state.pendingSteps.push({
    systemMessage: isAdvice(result.verdict) ? rendered : '',
    userMarkdown: rendered,
  })
  return null
}
