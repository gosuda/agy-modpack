import { review } from '../core/judge'
import type { TranscriptEntry } from '../core/transcript'
import { lastAssistantMessage, renderTranscript } from '../core/transcript'
import { outcomeOf, readStop, skipOf } from './stop-gate.lib'
import type { FeatureContext } from './shared'

export type StopGateDecision =
  | { readonly decision: 'continue'; readonly reason: string; readonly toast: string }
  | { readonly decision: 'settle'; readonly toast?: string | undefined }

export async function runStopGate(
  ctx: FeatureContext,
  payload: unknown,
  entries: readonly TranscriptEntry[],
): Promise<StopGateDecision | null> {
  if (!ctx.config.stop_gate.enabled) return null
  const stop = readStop(payload)
  if (stop.kind === 'settle' || stop.kind === 'malformed') {
    return { decision: 'settle' }
  }
  if (ctx.judge === null) {
    const skipped = skipOf('no judge is configured')
    ctx.note('stop_gate', skipped.receipt)
    return { decision: 'settle', toast: skipped.toast }
  }
  const reply = lastAssistantMessage(entries)
  const fallback = reply !== '' ? reply : renderTranscript(entries)
  if (fallback.trim() === '') {
    const skipped = skipOf('the reply held no text')
    ctx.note('stop_gate', skipped.receipt)
    return { decision: 'settle', toast: skipped.toast }
  }

  const result = await review(ctx.judgeHost, ctx.judge, { route: 'stop', text: fallback })
  if (result.kind === 'skipped') {
    ctx.note('stop_gate', result.reason)
  } else {
    ctx.note('stop_gate', `${result.verdict} @${result.risk.toFixed(2)}`)
  }
  const outcome = outcomeOf(result)
  switch (outcome.kind) {
    case 'continue':
      return { decision: 'continue', reason: outcome.reason, toast: outcome.toast }
    case 'settle':
      return { decision: 'settle', toast: outcome.toast }
    case 'skip':
      return { decision: 'settle', toast: outcome.toast }
  }
}
