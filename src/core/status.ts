import { JUDGE_ORIGINS, OPTION_META, isConfigKey, isSecretKey, type ModpackConfig, type ParseResult, type Provider } from './config'
import { FEATURES, PLUGIN, SECRET_KEYS, type SecretKey } from './features'
import type { ClockHost, HttpHost } from './host'
import { ask, judgeFor, judgeSettings, loopbackJudgeOrigin, type JudgeClient } from './judge'
import type { Questions } from './judge.lib'
import {
  EnvKeys,
  JUDGE_KEY_FIELDS,
  KEY_VARIABLES,
  ROUTE_KEY_FIELDS,
  howToSet,
  readEnvKeys,
  readKeyVariable,
  type EnvSource,
  type KeyRead,
  type KeyVariable,
} from './key-variable'
import { Outbound } from './outbound'
import { oneLine, Receipts, type Standing } from './receipts'
import { CATALOG, Router, routerFor } from './routes'
import { loadParsedConfig, loadReceipts, resetConfig, saveConfigValue } from './store'

export type StatusHost = {
  readonly http: HttpHost
  readonly clock: Pick<ClockHost, 'now'>
  readonly env: EnvSource
}

function featureRow(isOn: boolean, standing: Standing): string {
  if (!isOn) return 'off'
  switch (standing.kind) {
    case 'running': {
      const head = standing.note === null ? 'on' : 'on: ' + standing.note
      if (standing.fallbacks.length === 0) return head
      const more = standing.dropped > 0 ? ' (and ' + standing.dropped + ' later notes)' : ''
      return head + ', fell back: ' + standing.fallbacks.join('; ') + more
    }
    case 'failed':
      return 'failed: ' + standing.reason
    default: {
      const unknown: never = standing
      return unknown
    }
  }
}

function keyRow(key: SecretKey, variable: KeyVariable | null, isApproved: boolean): string {
  if (!isApproved) return `not approved in key_variables (${KEY_VARIABLES[key]})`
  const read = variable?.read ?? null
  if (read === null) return `approved (${KEY_VARIABLES[key]}); not needed by active features`
  switch (read.kind) {
    case 'set':
      return `$${KEY_VARIABLES[key]} is set; its key is used`
    case 'unset':
      return `$${KEY_VARIABLES[key]} is not set`
    case 'failed':
      return read.reason
    case 'unnamed':
      return 'not named'
    default: {
      const unknown: never = read
      return unknown
    }
  }
}

function variableRow(name: string, read: KeyRead): string {
  switch (read.kind) {
    case 'unnamed':
      return 'not named'
    case 'unset':
      return `$${name} is not set; falls back to backend variable`
    case 'set':
      return `$${name} is set; its key is used`
    case 'failed':
      return `${read.reason}; falls back to backend variable`
    default: {
      const unknown: never = read
      return unknown
    }
  }
}

function table(rows: readonly (readonly [string, string])[]): string[] {
  if (rows.length === 0) return []
  const width = Math.max(...rows.map(([name]) => name.length)) + 2
  return rows.map(([name, value]) => '  ' + name.padEnd(width) + value)
}

export function buildEnvKeys(parsed: ParseResult): EnvKeys {
  const judgeSet = judgeSettings(parsed.config)
  const needed = new Set<SecretKey>()
  if (judgeSet !== null) needed.add(JUDGE_KEY_FIELDS[judgeSet.backend])
  if (parsed.config.ask_model.enabled) {
    for (const field of Object.values(ROUTE_KEY_FIELDS)) needed.add(field)
  } else {
    if (parsed.config.decision_memory.enabled) needed.add(ROUTE_KEY_FIELDS[parsed.config.decision_memory.route])
    if (parsed.config.turn_watchdog.enabled) needed.add(ROUTE_KEY_FIELDS[parsed.config.turn_watchdog.route])
  }
  const activeApproved = parsed.approvedKeyVariables.filter((field) => needed.has(field))
  return new EnvKeys(activeApproved, judgeSet?.keyVariable ?? null)
}

export async function formatStatus(dataDir: string, envSource: EnvSource): Promise<string> {
  const [parsed, receipts] = await Promise.all([loadParsedConfig(dataDir), loadReceipts(dataDir)])
  const envKeys = buildEnvKeys(parsed)
  readEnvKeys(envSource, envKeys)
  const { config, approvedKeyVariables, issues } = parsed

  const outbound = new Outbound({}, envKeys)
  const judge = judgeFor(config, envKeys, outbound, receipts)
  const routes = routerFor(config, outbound, envKeys)

  const lines = [`${PLUGIN} status`, '', 'Features']
  lines.push(...table(FEATURES.map((feature) => [feature.label, featureRow(config[feature.id].enabled, receipts.standing(feature.id))])))

  lines.push('', 'Keys (values are never shown)')
  lines.push(...table(SECRET_KEYS.map((key) => [key, keyRow(key, envKeys.variable(key), approvedKeyVariables.includes(key))])))

  const sessionRows: [string, string][] = [['Config directory', dataDir]]
  if (judge !== null) {
    sessionRows.push(['Judge backend', `${judge.settings.backend} (${judge.settings.model})`])
    if (judge.settings.origin !== JUDGE_ORIGINS[judge.settings.backend]) sessionRows.push(['Judge origin', judge.settings.origin])
    if (envKeys.judge.name !== null) sessionRows.push(['Judge key variable', variableRow(envKeys.judge.name, readKeyVariable(envSource, envKeys.judge))])
  }
  if (routes !== null) {
    for (const provider of PROVIDERS) {
      sessionRows.push([`Route · ${CATALOG[provider].name}`, `${routes.model(provider)} (${routes.key(provider) === null ? 'no key' : 'key set'})`])
    }
  }
  lines.push('', 'Session', ...table(sessionRows))

  const keyless = neededKeyless(config, judge, routes, envKeys)
  if (keyless.length > 0) {
    lines.push('', 'Warnings', ...keyless.map((line) => '  ' + line))
  }

  lines.push('', issues.length === 0 ? 'No option problems.' : 'Option problems (each uses its default)')
  lines.push(...issues.map((issue) => '  ' + issue.key + ': ' + issue.message))
  return lines.join('\n')
}

const isProvider = (key: string): key is Provider => Object.hasOwn(CATALOG, key)
const PROVIDERS: readonly Provider[] = Object.keys(CATALOG).filter(isProvider)
const JUDGE_NAMES = { typesafe: 'Judge (TypeSafe)', openrouter: 'Judge (OpenRouter)' } as const

function neededKeyless(config: ModpackConfig, judge: JudgeClient | null, routes: Router | null, envKeys: EnvKeys): readonly string[] {
  const warnings: string[] = []
  if (judge !== null && judge.key === null) {
    warnings.push(`No usable key for ${JUDGE_NAMES[judge.settings.backend]}; ${howToSet(envKeys, JUDGE_KEY_FIELDS[judge.settings.backend])}`)
  }
  if (routes === null) return warnings
  const needed = new Set<Provider>()
  if (config.ask_model.enabled) needed.add(config.ask_model.defaultRoute)
  if (config.decision_memory.enabled) needed.add(config.decision_memory.route)
  if (config.turn_watchdog.enabled) needed.add(config.turn_watchdog.route)
  for (const provider of needed) {
    if (routes.key(provider) === null) {
      warnings.push(`No usable key for ${CATALOG[provider].name}; ${howToSet(envKeys, ROUTE_KEY_FIELDS[provider])}`)
    }
  }
  return warnings
}

type ProbeTarget =
  | { readonly kind: 'judge'; readonly name: string; readonly judge: JudgeClient }
  | { readonly kind: 'route'; readonly name: string; readonly provider: Provider; readonly routes: Router }

const PROBE_STATE = { probe: `This is a connection check from the ${PLUGIN} plugin.` } as const
const PROBE_QUESTIONS: Questions = { probe: { type: 'noul', instructions: 'Is the text in `probe` a connection check?' } }
const PROBE_ASK = { prompt: 'Reply with the word ok.', maxTokens: 256, timeoutMs: 30_000 } as const

export async function runProbe(
  dataDir: string,
  host: StatusHost,
  confirm: boolean,
  baseOverrides: { readonly [P in Provider]?: string } = {},
): Promise<string> {
  if (!confirm) {
    return 'Confirmation required: probing makes one paid request to each active judge and provider backend. Re-run with confirm=true after user confirmation.'
  }
  const [parsed, receipts] = await Promise.all([loadParsedConfig(dataDir), loadReceipts(dataDir)])
  const envKeys = buildEnvKeys(parsed)
  readEnvKeys(host.env, envKeys)
  const outbound = new Outbound({}, envKeys)
  const judge = judgeFor(parsed.config, envKeys, outbound, receipts, null, undefined, loopbackJudgeOrigin(host.env))
  const routes = routerFor(parsed.config, outbound, envKeys, baseOverrides)

  const calls: ProbeTarget[] = []
  const keyless: string[] = []
  if (judge !== null) {
    const name = JUDGE_NAMES[judge.settings.backend]
    if (judge.key === null) keyless.push(name)
    else calls.push({ kind: 'judge', name, judge })
  }
  if (routes !== null) {
    const used = new Set<Provider>()
    if (parsed.config.decision_memory.enabled) used.add(parsed.config.decision_memory.route)
    if (parsed.config.turn_watchdog.enabled) used.add(parsed.config.turn_watchdog.route)
    for (const provider of PROVIDERS) {
      if (!parsed.config.ask_model.enabled && !used.has(provider)) continue
      const name = CATALOG[provider].name
      if (routes.key(provider) === null) keyless.push(name)
      else calls.push({ kind: 'route', name, provider, routes })
    }
  }

  if (calls.length === 0) {
    const why = keyless.length === 0 ? 'no switched-on feature calls a judge or a provider' : 'no usable key is set for ' + keyless.join(', ')
    return 'Nothing to probe: ' + why + '. Nothing was called.'
  }

  const rows = await Promise.all(calls.map((target) => probeOne(host, target)))
  const unasked = keyless.map((name) => [name, 'not called: no usable key is set'] as const)
  return ['Probe: one call to each judge and provider in use', ...table([...rows, ...unasked])].join('\n')
}

async function probeOne(host: StatusHost, target: ProbeTarget): Promise<readonly [string, string]> {
  const started = await host.clock.now()
  const took = async (): Promise<string> => Math.round((await host.clock.now()) - started) + ' ms'
  switch (target.kind) {
    case 'judge': {
      const answer = await ask(host, target.judge, PROBE_STATE, PROBE_QUESTIONS)
      if (answer.kind === 'unavailable') return [target.name, 'failed: ' + answer.reason]
      return [target.name, 'ok in ' + (await took()) + ', answered by ' + answer.model]
    }
    case 'route': {
      const done = await target.routes.complete((url, init) => host.http.fetch(url, init), target.provider, PROBE_ASK)
      if (done.kind === 'failed') return [target.name, 'failed: ' + done.reason]
      const model = oneLine(done.model)
      return [target.name, 'ok in ' + (await took()) + ', answered by ' + (model === '' ? 'a model it did not name' : model)]
    }
    default: {
      const unknown: never = target
      return unknown
    }
  }
}

export function coerceConfigValue(key: string, raw: unknown): unknown {
  const meta = OPTION_META.find((item) => item.key === key)
  if (meta === undefined || raw === undefined) return raw
  if (meta.type === 'boolean') {
    if (typeof raw === 'boolean') return raw
    if (typeof raw === 'string') {
      const normalized = raw.trim().toLowerCase()
      if (normalized === 'true') return true
      if (normalized === 'false') return false
    }
    return raw
  }
  if (meta.type === 'number') {
    if (typeof raw === 'number') return raw
    if (typeof raw === 'string' && raw.trim() !== '') {
      const parsed = Number(raw.trim())
      if (Number.isFinite(parsed)) return parsed
    }
    return raw
  }
  return raw
}

export type ConfigActionResult = {
  readonly isError: boolean
  readonly changed: boolean
  readonly text: string
}

export async function executeConfigAction(
  dataDir: string,
  action: 'get' | 'set' | 'reset',
  key?: string,
  rawValue?: unknown,
): Promise<ConfigActionResult> {
  if (action === 'get') {
    const parsed = await loadParsedConfig(dataDir)
    if (key !== undefined && key.trim() !== '') {
      const k = key.trim()
      if (isSecretKey(k)) {
        return {
          isError: true,
          changed: false,
          text: `${k} is never saved to config.json; set ${KEY_VARIABLES[k]} in your environment and approve it in key_variables`,
        }
      }
      if (!isConfigKey(k)) {
        return { isError: true, changed: false, text: `Unknown config key ${JSON.stringify(k)}` }
      }
      const meta = OPTION_META.find((item) => item.key === k)
      const current = parsed.raw[k]
      const lines = [
        `${k} = ${JSON.stringify(current)}`,
        ...(meta === undefined
          ? []
          : [
              `Title: ${meta.title}`,
              `Type: ${meta.type} (default: ${JSON.stringify(meta.default)})`,
              `Description: ${meta.description}`,
              ...(meta.options === undefined ? [] : [`Options: ${meta.options.join(', ')}`]),
            ]),
      ]
      return { isError: false, changed: false, text: lines.join('\n') }
    }
    const rows = OPTION_META.map((meta) => [meta.key, JSON.stringify(parsed.raw[meta.key])] as const)
    const lines = [`${PLUGIN} config (${dataDir})`, '', ...table(rows)]
    if (parsed.issues.length > 0) {
      lines.push('', 'Issues', ...parsed.issues.map((issue) => `  ${issue.key}: ${issue.message}`))
    }
    return { isError: false, changed: false, text: lines.join('\n') }
  }

  if (action === 'set') {
    if (key === undefined || key.trim() === '') {
      return { isError: true, changed: false, text: 'Missing config key for set.' }
    }
    if (rawValue === undefined) {
      return { isError: true, changed: false, text: `Missing value for ${key}.` }
    }
    const k = key.trim()
    const coerced = coerceConfigValue(k, rawValue)
    const res = await saveConfigValue(dataDir, k, coerced)
    if (!res.ok) {
      return { isError: true, changed: false, text: `Refused ${k}: ${res.reason}` }
    }
    const applied = isConfigKey(k) ? res.parsed.raw[k] : coerced
    return { isError: false, changed: true, text: `Updated ${k} = ${JSON.stringify(applied)}` }
  }

  const k = key !== undefined && key.trim() !== '' ? key.trim() : undefined
  const res = await resetConfig(dataDir, k)
  if (!res.ok) {
    return { isError: true, changed: false, text: `Refused reset${k === undefined ? '' : ' ' + k}: ${res.reason}` }
  }
  return {
    isError: false,
    changed: true,
    text: k === undefined ? 'Reset all config options to defaults (all features off).' : `Reset ${k} to default.`,
  }
}
