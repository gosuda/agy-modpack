import { loadRules } from '../core/rules'
import type { Rule } from '../core/rules.lib'
import type { ConversationState, PendingStep } from '../core/store'
import type { TranscriptEntry } from '../core/transcript'
import type { HookToolCall } from '../core/tools'
import {
  asksToInterruptProse,
  callPaths,
  callReminder,
  gapOf,
  matchProse,
  matchToolCall,
  pathCandidates,
  patternRules,
  proseReminder,
  refusal,
  refusesCalls,
  Repeats,
  shownPath,
  type Hit,
  type Shown,
} from './stream-rules.lib'
import type { FeatureContext } from './shared'

export type StreamRuleDecision = {
  readonly decision: 'deny'
  readonly reason: string
}

function toShown(hit: Hit, ctx: FeatureContext): Shown {
  return {
    name: hit.rule.name,
    path: shownPath(hit.rule.path, ctx.workspaceRoot),
    excerpt: hit.excerpt,
    body: hit.rule.body,
  }
}

async function activePatternRules(ctx: FeatureContext): Promise<readonly Rule[]> {
  if (!ctx.config.stream_rules.enabled || ctx.ruleBook === null) return []
  const loaded = await loadRules(ctx.ruleHost, ctx.ruleBook)
  const rules = patternRules(loaded.rules)
  ctx.note('stream_rules', `${rules.length} pattern rules`)
  return rules
}

export async function preToolStreamRules(
  ctx: FeatureContext,
  call: HookToolCall,
  state: ConversationState,
): Promise<StreamRuleDecision | null> {
  const cfg = ctx.config.stream_rules
  if (!cfg.enabled) return null
  const rules = await activePatternRules(ctx)
  if (rules.length === 0) return null

  const hits = matchToolCall(rules, call, ctx.workspaceRoot, '')
  const refusingHits = hits.filter((hit) => refusesCalls(hit.rule, cfg.interruptMode))
  if (refusingHits.length === 0) return null

  const repeats = new Repeats(state.streamStep, state.streamFired)
  const due: Hit[] = []
  let hasAgain = false

  for (const hit of refusingHits) {
    const claim = repeats.claim(hit.rule.name, gapOf(hit.rule, cfg.repeatMode, cfg.repeatGap), 'refuse')
    if (claim.kind === 'fire') {
      due.push(hit)
    } else if (claim.kind === 'again') {
      hasAgain = true
      due.push(hit)
    }
  }

  if (due.length === 0 && !hasAgain) return null
  const serialized = repeats.serialize()
  state.streamStep = serialized.step
  state.streamFired = serialized.fired
  return {
    decision: 'deny',
    reason: refusal(call.name, due.map((hit) => toShown(hit, ctx))),
  }
}

export async function postToolStreamRules(
  ctx: FeatureContext,
  call: HookToolCall,
  state: ConversationState,
): Promise<void> {
  const cfg = ctx.config.stream_rules
  if (!cfg.enabled) return
  const rules = await activePatternRules(ctx)
  if (rules.length === 0) return

  const hits = matchToolCall(rules, call, ctx.workspaceRoot, '')
  const reminding = hits.filter((hit) => !refusesCalls(hit.rule, cfg.interruptMode))
  if (reminding.length === 0) return

  const repeats = new Repeats(state.streamStep, state.streamFired)
  const due: Hit[] = []
  for (const hit of reminding) {
    const claim = repeats.claim(hit.rule.name, gapOf(hit.rule, cfg.repeatMode, cfg.repeatGap), 'remind')
    if (claim.kind === 'fire') due.push(hit)
  }
  if (due.length === 0) return

  const serialized = repeats.serialize()
  state.streamStep = serialized.step
  state.streamFired = serialized.fired
  const paths = pathCandidates(callPaths(call), ctx.workspaceRoot).map((p) => shownPath(p, ctx.workspaceRoot))
  const text = callReminder(
    call.name,
    paths,
    due.map((hit) => toShown(hit, ctx)),
  )
  state.pendingSteps.push({
    systemMessage: text,
    userMarkdown: `Stream rules: \`${call.name}\` matched ${due.map((hit) => `"${hit.rule.name}"`).join(', ')}.`,
  })
}

export type StreamProseResult = {
  readonly steps: readonly PendingStep[]
  readonly forceContinue: boolean
}

export async function postInvocationStreamRules(
  ctx: FeatureContext,
  entries: readonly TranscriptEntry[],
  state: ConversationState,
): Promise<StreamProseResult> {
  const cfg = ctx.config.stream_rules
  if (!cfg.enabled) return { steps: [], forceContinue: false }
  const rules = await activePatternRules(ctx)
  if (rules.length === 0 || entries.length === 0) {
    return { steps: [], forceContinue: false }
  }

  const repeats = new Repeats(state.streamStep, state.streamFired)
  const steps: PendingStep[] = []
  let forceContinue = false

  for (const entry of entries) {
    if (entry.type !== 'PLANNER_RESPONSE') continue
    if (entry.text === '' && entry.thinking === '') continue
    repeats.begin()
    const { hits } = matchProse(rules, '', entry.text, entry.thinking)
    const due = hits.filter((hit) => {
      const claim = repeats.claim(hit.rule.name, gapOf(hit.rule, cfg.repeatMode, cfg.repeatGap), 'prose')
      return claim.kind === 'fire'
    })
    if (due.length === 0) continue

    if (due.some((hit) => asksToInterruptProse(hit.rule))) forceContinue = true
    const message = proseReminder(due.map((hit) => ({ ...toShown(hit, ctx), source: hit.source })))
    steps.push({
      systemMessage: message,
      userMarkdown: `Stream rules matched ${due.map((hit) => `"${hit.rule.name}"`).join(', ')}.`,
    })
  }

  const serialized = repeats.serialize()
  state.streamStep = serialized.step
  state.streamFired = serialized.fired
  return { steps, forceContinue }
}
