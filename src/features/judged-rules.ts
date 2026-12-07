import { ask } from '../core/judge'
import { loadRules } from '../core/rules'
import type { ConversationState, PendingStep } from '../core/store'
import type { HookToolCall } from '../core/tools'
import {
  candidates,
  capped,
  hitsOf,
  judgedRules,
  noticeOf,
  pathsOf,
  questionsOf,
  Repeats,
  skipOf,
  subjectOf,
  toolAliasesForEdit,
  unseen,
  warningOf,
  written,
  type Hit,
  type JudgedRule,
  type Output,
} from './judged-rules.lib'
import { shownPath } from './stream-rules.lib'
import type { FeatureContext } from './shared'

async function loadJudged(ctx: FeatureContext): Promise<readonly JudgedRule[]> {
  if (!ctx.config.judged_rules.enabled || ctx.ruleBook === null) return []
  const set = await loadRules(ctx.ruleHost, ctx.ruleBook)
  const rules = judgedRules(set.rules)
  const hidden = unseen(rules)
  if (hidden > 0) ctx.fallBack('judged_rules', `${hidden} rule(s) apply outside edits/replies`)
  ctx.note('judged_rules', `${rules.length} judged rules`)
  return rules
}

async function evaluateOutput(
  ctx: FeatureContext,
  output: Output,
  state: ConversationState,
): Promise<PendingStep | null> {
  const cfg = ctx.config.judged_rules
  if (!cfg.enabled || ctx.judge === null) return null
  const rules = await loadJudged(ctx)
  if (rules.length === 0) return null

  const repeats = new Repeats(state.judgedTurn, state.judgedWarnedAt)
  const cands = candidates(rules, output, repeats)
  if (cands.length === 0) return null

  const answer = await ask(ctx.judgeHost, ctx.judge, { output: output.content }, questionsOf(cands))
  if (answer.kind === 'unavailable') {
    const notice = skipOf(output.subject, answer.reason)
    ctx.note('judged_rules', answer.reason)
    return { systemMessage: '', userMarkdown: notice }
  }

  const hits: readonly Hit[] = hitsOf(cands, answer.answers, cfg.threshold)
  const claimed = repeats.claim(hits)
  const serialized = repeats.serialize()
  state.judgedTurn = serialized.turn
  state.judgedWarnedAt = serialized.warnedAt
  if (claimed.length === 0) return null

  const warning = warningOf(claimed, output.subject, (rule) => shownPath(rule.path, ctx.workspaceRoot))
  const notice = noticeOf(claimed, output.subject)
  ctx.note('judged_rules', notice)
  return { systemMessage: warning, userMarkdown: notice }
}

export async function postToolJudgedRules(
  ctx: FeatureContext,
  call: HookToolCall,
  state: ConversationState,
): Promise<void> {
  if (!ctx.config.judged_rules.enabled || ctx.judge === null) return
  const edit = written(call)
  if (edit === null) return
  const paths = pathsOf(edit.path, ctx.workspaceRoot)
  const step = await evaluateOutput(
    ctx,
    {
      content: capped(edit.text),
      subject: subjectOf({ kind: 'edit', tool: call.name, path: edit.path }, null),
      target: { source: 'tool', tool: toolAliasesForEdit(call.name), paths, agent: '' },
    },
    state,
  )
  if (step !== null) state.pendingSteps.push(step)
}

export async function postInvocationJudgedRules(
  ctx: FeatureContext,
  replyTexts: readonly string[],
  state: ConversationState,
): Promise<readonly PendingStep[]> {
  if (!ctx.config.judged_rules.enabled || ctx.judge === null || replyTexts.length === 0) return []
  const combined = replyTexts.join('\n\n').trim()
  if (combined === '') return []

  const step = await evaluateOutput(
    ctx,
    {
      content: capped(combined),
      subject: subjectOf({ kind: 'reply' }, null),
      target: { source: 'text', agent: '' },
    },
    state,
  )
  return step === null ? [] : [step]
}
