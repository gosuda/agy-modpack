import * as v from '../../vendor/valibot/index.mjs'
import type { ModpackConfig, Provider, Routes, Secret } from './config'
import { PLUGIN, VERSION } from './features'
import { parseLoopbackHttpOrigin, type HttpInit, type HttpResponse } from './host'
import { ROUTE_KEY_FIELDS, howToSet, type EnvKeys, type EnvSource } from './key-variable'
import type { Outbound } from './outbound'
import { oneLine } from './receipts'

export type ModelSpec = { readonly id: string; readonly contextWindow: number; readonly maxOutput: number }

export type ProviderSpec = {
  readonly name: string
  readonly base: string
  readonly models: readonly [ModelSpec, ...ModelSpec[]]
}

const NOT_STATED = 128_000

export const CATALOG: { readonly [P in Provider]: ProviderSpec } = {
  minimax: {
    name: 'MiniMax',
    base: 'https://api.minimax.io/anthropic',
    models: [
      { id: 'MiniMax-M4', contextWindow: 1_000_000, maxOutput: NOT_STATED },
      { id: 'MiniMax-M3.1-Flash', contextWindow: 1_000_000, maxOutput: NOT_STATED },
      { id: 'MiniMax-M3', contextWindow: 1_000_000, maxOutput: NOT_STATED },
    ],
  },
  moonshot: {
    name: 'Moonshot',
    base: 'https://api.moonshot.ai/anthropic',
    models: [
      { id: 'kimi-k3.1-pro', contextWindow: 1_048_576, maxOutput: NOT_STATED },
      { id: 'kimi-k3.1-pro-highspeed', contextWindow: 1_048_576, maxOutput: NOT_STATED },
      { id: 'kimi-k3', contextWindow: 1_048_576, maxOutput: NOT_STATED },
    ],
  },
  zai: {
    name: 'Z.ai',
    base: 'https://api.z.ai/api/anthropic',
    models: [
      { id: 'glm-5.4', contextWindow: 1_000_000, maxOutput: 128_000 },
      { id: 'glm-5.3', contextWindow: 1_000_000, maxOutput: 128_000 },
    ],
  },
  deepseek: {
    name: 'DeepSeek',
    base: 'https://api.deepseek.com/anthropic',
    models: [
      { id: 'deepseek-v4-pro', contextWindow: 1_000_000, maxOutput: 384_000 },
      { id: 'deepseek-flash', contextWindow: 1_000_000, maxOutput: 384_000 },
    ],
  },
  openrouter: {
    name: 'OpenRouter',
    base: 'https://openrouter.ai/api',
    models: [{ id: 'openai/gpt-5.6-terra', contextWindow: 1_050_000, maxOutput: 128_000 }],
  },
}

export const UNLISTED: Omit<ModelSpec, 'id'> = { contextWindow: 128_000, maxOutput: 32_000 }

const ASK_MAX_TOKENS = 32_000
const ASK_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const USER_AGENT = PLUGIN + '/' + VERSION

export type Fetch = (url: string, init: HttpInit) => Promise<HttpResponse>

export type Ask = { readonly prompt: string; readonly system?: string; readonly maxTokens?: number; readonly timeoutMs?: number }
export type Usage = { readonly inputTokens: number; readonly outputTokens: number }

export type Completion =
  | { readonly kind: 'completed'; readonly text: string; readonly model: string; readonly usage: Usage }
  | { readonly kind: 'failed'; readonly reason: string }

type Route =
  | { readonly kind: 'ready'; readonly spec: ProviderSpec; readonly model: string; readonly limits: Omit<ModelSpec, 'id'>; readonly key: string }
  | { readonly kind: 'failed'; readonly reason: string }

const Text = v.object({ type: v.literal('text'), text: v.string() })
const Answer = v.object({
  model: v.string(),
  content: v.array(v.unknown()),
  usage: v.object({ input_tokens: v.number(), output_tokens: v.number() }),
  stop_reason: v.optional(v.nullable(v.string())),
})
const ProviderError = v.object({ error: v.object({ message: v.string() }) })

function headers(key: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    authorization: 'Bearer ' + key,
    'user-agent': USER_AGENT,
  }
}

function clamp(value: number | undefined, fallback: number, max: number): number {
  return Math.min(value !== undefined && Number.isInteger(value) && value >= 1 ? value : fallback, max)
}

function failed(reason: string): { readonly kind: 'failed'; readonly reason: string } {
  return { kind: 'failed', reason }
}

/**
 * Provider routes for ask_model, decision_memory, and turn_watchdog.
 * Every prompt and system text passes Outbound.redact() before sending.
 */
export class Router {
  readonly #routes: Routes
  readonly #outbound: Outbound
  readonly #env: EnvKeys
  readonly #baseOverrides: { readonly [P in Provider]?: string }

  constructor(routes: Routes, outbound: Outbound, env: EnvKeys, baseOverrides: { readonly [P in Provider]?: string } = {}) {
    this.#routes = routes
    this.#outbound = outbound
    this.#env = env
    this.#baseOverrides = baseOverrides
  }

  key(provider: Provider): Secret | null {
    return this.#env.key(ROUTE_KEY_FIELDS[provider])
  }

  model(provider: Provider): string {
    return this.#routes[provider].model ?? CATALOG[provider].models[0].id
  }

  async complete(fetch: Fetch, provider: Provider, ask: Ask): Promise<Completion> {
    const route = this.#route(provider)
    if (route.kind === 'failed') return route
    let body: string
    try {
      const prompt = this.#outbound.redact(ask.prompt)
      const instructions = ask.system === undefined ? {} : { system: this.#outbound.redact(ask.system) }
      const maxTokens = clamp(ask.maxTokens, ASK_MAX_TOKENS, route.limits.maxOutput)
      body = JSON.stringify({ model: route.model, max_tokens: maxTokens, ...instructions, messages: [{ role: 'user', content: prompt }] })
    } catch (error) {
      return failed('not sent: ' + oneLine(error))
    }
    const timeoutMs = clamp(ask.timeoutMs, ASK_TIMEOUT_MS, MAX_TIMEOUT_MS)
    const base = this.#baseOverrides[provider] ?? route.spec.base
    let response: HttpResponse
    try {
      response = await fetch(base + '/v1/messages', {
        method: 'POST',
        headers: headers(route.key),
        body,
        redirect: 'manual',
        timeoutMs,
      })
    } catch (error) {
      return failed('could not reach ' + route.spec.name + ': ' + this.#quote(error))
    }
    return this.#answer(route.spec, response)
  }

  #route(provider: Provider): Route {
    const spec = CATALOG[provider]
    const key = this.key(provider)
    if (key === null) return failed('no ' + spec.name + ' key is set; ' + howToSet(this.#env, ROUTE_KEY_FIELDS[provider]))
    const model = this.model(provider)
    const listed = spec.models.find((item) => item.id.toLowerCase() === model.toLowerCase())
    return { kind: 'ready', spec, model, limits: listed ?? UNLISTED, key: key.reveal() }
  }

  #answer(spec: ProviderSpec, response: HttpResponse): Completion {
    let json: unknown = null
    try {
      json = JSON.parse(response.text)
    } catch {
      // Read below as non-JSON error body.
    }
    if (!response.ok) {
      const error = v.safeParse(ProviderError, json)
      const detail = error.success ? error.output.error.message : response.status >= 300 && response.status < 400 ? 'a redirect, not followed' : response.text
      return failed(spec.name + ' answered ' + response.status + ': ' + this.#quote(detail))
    }
    const answer = v.safeParse(Answer, json)
    if (!answer.success) return failed(spec.name + ' answered with a body that is not a Messages response')
    const text = answer.output.content.flatMap((item) => {
      const part = v.safeParse(Text, item)
      return part.success ? [part.output.text] : []
    })
    if (text.length === 0) return failed(spec.name + ' answered with no text (stop reason: ' + (answer.output.stop_reason ?? 'none') + ')')
    const { input_tokens: inputTokens, output_tokens: outputTokens } = answer.output.usage
    return { kind: 'completed', text: text.join(''), model: answer.output.model, usage: { inputTokens, outputTokens } }
  }

  #quote(value: unknown): string {
    try {
      return this.#outbound.redact(oneLine(value))
    } catch {
      return 'its message was withheld, because the outbound gate is closed'
    }
  }
}

export function loopbackRouteOverrides(env: EnvSource): { readonly [P in Provider]?: string } {
  const raw = env.get('AGY_MODPACK_TEST_ROUTES')
  if (raw === undefined || raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const overrides: { [P in Provider]?: string } = {}
  const providers: readonly Provider[] = ['minimax', 'moonshot', 'zai', 'deepseek', 'openrouter']
  for (const provider of providers) {
    const candidate = Object.hasOwn(parsed, provider) ? Reflect.get(parsed, provider) : undefined
    if (typeof candidate !== 'string') continue
    const loopback = parseLoopbackHttpOrigin(candidate)
    if (loopback !== undefined) overrides[provider] = loopback
  }
  return overrides
}

export function routerFor(
  config: ModpackConfig,
  outbound: Outbound,
  env: EnvKeys,
  baseOverrides: { readonly [P in Provider]?: string } = {},
): Router | null {
  const routes = config.ask_model.enabled
    ? config.ask_model.routes
    : config.decision_memory.enabled
      ? config.decision_memory.routes
      : config.turn_watchdog.enabled
        ? config.turn_watchdog.routes
        : null
  return routes === null ? null : new Router(routes, outbound, env, baseOverrides)
}
