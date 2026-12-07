import type { Provider } from '../core/config'
import { NAME, ROUTES, readInput, reply, toolDescription } from './ask-model.lib'
import type { FeatureContext } from './shared'

export type McpToolSpec = {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export type ToolCallOutput = {
  readonly isError: boolean
  readonly text: string
}

export function askModelToolSpec(ctx: FeatureContext): McpToolSpec {
  const cfg = ctx.config.ask_model
  const hasKey = (provider: Provider): boolean => (ctx.router?.key(provider) ?? null) !== null
  const description = cfg.enabled
    ? toolDescription(cfg, hasKey)
    : 'Asks an external model one question and returns its answer.'
  return {
    name: NAME,
    description,
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The complete self-contained question for the external model.' },
        route: { type: 'string', enum: ROUTES, description: 'Optional provider route override.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  }
}

export async function handleAskModelTool(
  ctx: FeatureContext,
  args: unknown,
): Promise<ToolCallOutput> {
  if (!ctx.config.ask_model.enabled) {
    return { isError: true, text: 'ask_model is off. Switch ask_model=true via modpack_config first.' }
  }
  const input = readInput(args)
  if (input.kind === 'refused') {
    return { isError: true, text: input.reason }
  }
  if (ctx.router === null) {
    return { isError: true, text: 'ask_model: router is not initialized' }
  }
  const provider = input.route ?? ctx.config.ask_model.defaultRoute
  const completion = await ctx.router.complete((url, init) => ctx.host.http.fetch(url, init), provider, {
    prompt: input.prompt,
  })
  const formatted = reply(provider, completion)
  if (formatted.ok) {
    ctx.note('ask_model', `${provider} ok`)
    return { isError: false, text: formatted.text }
  }
  ctx.note('ask_model', `failed: ${formatted.reason}`)
  return { isError: true, text: formatted.reason }
}
