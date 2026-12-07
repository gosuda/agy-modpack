import type { ModpackConfig } from '../core/config'
import type { ConversationState } from '../core/store'
import type { HookToolCall } from '../core/tools'
import { callKey, LoopGuard, refusal } from './loop-guard.lib'

export type LoopGuardBlock = {
  readonly decision: 'deny'
  readonly reason: string
}

export function preToolLoopGuard(
  state: ConversationState,
  call: HookToolCall,
  config: ModpackConfig,
): LoopGuardBlock | null {
  if (!config.loop_guard.enabled) return null
  let key: string
  try {
    key = callKey(call.name, call.args)
  } catch {
    return null
  }
  const guard = new LoopGuard(config.loop_guard.limit, state.loopGuard)
  const admitted = guard.admit(key)
  state.loopGuard = guard.entries()
  if (admitted) return null
  return {
    decision: 'deny',
    reason: refusal(call.name, config.loop_guard.limit),
  }
}

export function postToolLoopGuard(
  state: ConversationState,
  call: HookToolCall,
  config: ModpackConfig,
  hasError: boolean,
): void {
  if (!config.loop_guard.enabled || hasError) return
  let key: string
  try {
    key = callKey(call.name, call.args)
  } catch {
    return
  }
  const guard = new LoopGuard(config.loop_guard.limit, state.loopGuard)
  guard.succeeded(key)
  state.loopGuard = guard.entries()
}
