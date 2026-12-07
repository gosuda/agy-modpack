import * as v from '../../vendor/valibot/index.mjs'
import { PLUGIN } from '../core/features'
import type { ReviewResult } from '../core/judge'
import { BLOCK_AT, notice, scoreText, VERDICT_WORDS } from '../core/judge.lib'

const StopPayload = v.looseObject({
  continuationActive: v.optional(v.boolean()),
  terminationReason: v.optional(v.string()),
  transcriptPath: v.optional(v.string()),
})

export type StopRead =
  | { readonly kind: 'settle' }
  | { readonly kind: 'review' }
  | { readonly kind: 'malformed' }

/**
 * Stop gate only blocks once per turn chain on normal completion (NO_TOOL_CALL)
 * while continuationActive is false.
 */
export function readStop(payload: unknown): StopRead {
  const parsed = v.safeParse(StopPayload, payload)
  if (!parsed.success) return { kind: 'malformed' }
  if (parsed.output.continuationActive === true) return { kind: 'settle' }
  const reason = parsed.output.terminationReason
  if (reason !== undefined && reason !== 'NO_TOOL_CALL') return { kind: 'settle' }
  return { kind: 'review' }
}

export type StopOutcome =
  | { readonly kind: 'continue'; readonly reason: string; readonly toast: string }
  | { readonly kind: 'settle'; readonly toast: string }
  | { readonly kind: 'skip'; readonly receipt: string; readonly toast: string }

export const STOP_ADVICE: string = `From the ${PLUGIN} Stop gate, not the user. @ is the highest P(defect); the gate blocks from ${BLOCK_AT.toFixed(2)}. Fix each material defect above, or say in one line why the judge is wrong, then finish.`

export function skipOf(cause: string): Extract<StopOutcome, { readonly kind: 'skip' }> {
  return { kind: 'skip', receipt: notice(cause), toast: `${PLUGIN}: Stop gate ${notice(cause)}.` }
}

export function outcomeOf(result: ReviewResult): StopOutcome {
  switch (result.kind) {
    case 'scorecard': {
      const verdict = `${VERDICT_WORDS[result.verdict]} ${scoreText(result.risk)}`
      return result.verdict === 'FAIL'
        ? {
            kind: 'continue',
            reason: `Stop gate review ${verdict}:\n${result.scorecard}\n${STOP_ADVICE}`,
            toast: `${PLUGIN}: Stop gate review ${verdict}.`,
          }
        : { kind: 'settle', toast: `${PLUGIN}: Stop gate review ${verdict}.` }
    }
    case 'skipped':
      return skipOf(result.reason)
    default: {
      const unknown: never = result
      return unknown
    }
  }
}
