import * as v from '../../vendor/valibot/index.mjs'
import type { Provider, Settings } from '../core/config'
import { oneLine } from '../core/receipts'
import { CATALOG, type Completion } from '../core/routes'

export const NAME = 'ask_model'

const isProvider = (key: string): key is Provider => Object.hasOwn(CATALOG, key)
export const ROUTES: readonly Provider[] = Object.keys(CATALOG).filter(isProvider)

type AskSettings = Settings['ask_model']

function modelOf(settings: AskSettings, provider: Provider): string {
  return settings.routes[provider].model ?? CATALOG[provider].models[0].id
}

export function toolDescription(settings: AskSettings, hasKey: (provider: Provider) => boolean): string {
  const lines = ROUTES.map((provider) => {
    const notes = [CATALOG[provider].name, ...(provider === settings.defaultRoute ? ['the default'] : []), ...(hasKey(provider) ? [] : ['no key set'])]
    return `- ${provider}: ${modelOf(settings, provider)} (${notes.join(', ')})`
  })
  return [
    'Asks an external model one question and returns its answer, headed by the model name and token counts.',
    'The other model sees only the prompt: no conversation, files, or tools. Put everything it needs in the prompt.',
    'The prompt leaves this machine through the outbound gate, which replaces known keys and secrets.',
    'Routes:',
    ...lines,
  ].join('\n')
}

const AskInput = v.object(
  {
    prompt: v.pipe(
      v.string('prompt must be the question as text'),
      v.check((text) => text.trim() !== '', 'prompt must not be empty'),
    ),
    route: v.optional(v.picklist(ROUTES, 'route must be one of: ' + ROUTES.join(', ') + '; leave it out to ask the default')),
  },
  'prompt is missing: give the question as text',
)

export type Input =
  | { readonly kind: 'input'; readonly prompt: string; readonly route: Provider | undefined }
  | { readonly kind: 'refused'; readonly reason: string }

export function readInput(call: unknown): Input {
  const parsed = v.safeParse(AskInput, call)
  if (!parsed.success) return { kind: 'refused', reason: 'ask_model: ' + parsed.issues.map((issue) => issue.message).join('; ') }
  return { kind: 'input', prompt: parsed.output.prompt, route: parsed.output.route }
}

export function reply(provider: Provider, completion: Completion): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string } {
  switch (completion.kind) {
    case 'completed': {
      const { model, usage, text } = completion
      const named = oneLine(model)
      const head =
        (named === '' ? 'A model it did not name' : named) +
        ' answered through ' +
        CATALOG[provider].name +
        ' (' +
        usage.inputTokens +
        ' input tokens, ' +
        usage.outputTokens +
        ' output tokens):'
      return { ok: true, text: head + '\n\n' + text }
    }
    case 'failed':
      return { ok: false, reason: completion.reason }
    default: {
      const unknownCompletion: never = completion
      return unknownCompletion
    }
  }
}
