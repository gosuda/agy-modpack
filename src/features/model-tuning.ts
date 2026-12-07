import type { PendingStep } from '../core/store'
import { resolveModelAxis, tuningText } from './model-tuning.lib'
import type { FeatureContext } from './shared'

export function sessionModelTuning(ctx: FeatureContext): PendingStep | null {
  if (!ctx.config.model_tuning.enabled) return null
  const modelId = ctx.modelName.trim()
  if (modelId === '') {
    ctx.note('model_tuning', 'waiting: model name unavailable at session start')
    return null
  }
  const text = tuningText(modelId, ctx.config.model_tuning.weight)
  if (text === null) {
    const axis = resolveModelAxis(modelId)
    ctx.note('model_tuning', `no directives matched ${axis.family}`)
    return null
  }
  ctx.note('model_tuning', `applied for ${modelId}`)
  return { systemMessage: text }
}
