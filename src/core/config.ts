import * as v from '../../vendor/valibot/index.mjs'
import { RE2JS } from '../../vendor/re2js/index.js'
import { FEATURES, GROUPS, SECRET_KEYS, type ConfigKey, type FeatureId, type SecretKey } from './features'

/** An API key. Prints as "[secret]" so no receipt or log ever carries one. */
export class Secret {
  readonly #value: string

  constructor(value: string) {
    this.#value = value
  }

  reveal(): string {
    return this.#value
  }

  toJSON(): string {
    return '[secret]'
  }

  toString(): string {
    return '[secret]'
  }
}

const BACKENDS = ['typesafe', 'openrouter'] as const
export const JUDGE_ORIGINS: { readonly [B in JudgeBackend]: string } = {
  typesafe: 'https://api.typesafe.ai',
  openrouter: 'https://openrouter.ai',
} as const
const PROVIDERS = ['minimax', 'moonshot', 'zai', 'deepseek', 'openrouter'] as const
const REVIEWER_MODELS = ['inherit', 'flash_lite', 'flash', 'pro'] as const
const CADENCES = ['each-edit', 'turn-end'] as const
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const
const INTERRUPT_MODES = ['tool-only', 'never'] as const
const REPEAT_MODES = ['once', 'after-gap'] as const
const WEIGHTS = ['auto', 'light', 'medium', 'heavy'] as const
const SEVERITIES = ['nit', 'concern', 'blocker'] as const
const ENGINES = ['d2', 'nomnoml'] as const
const D2_LAYOUTS = ['dagre', 'elk'] as const
const MERMAID_POLICIES = ['block', 'steer'] as const

export type JudgeBackend = (typeof BACKENDS)[number]
export type Provider = (typeof PROVIDERS)[number]
export type ReviewerModel = (typeof REVIEWER_MODELS)[number]
export type Severity = (typeof SEVERITIES)[number]

export type Judge = {
  readonly backend: JudgeBackend
  readonly model: string
  /** judge_base_url when set, else the backend's own origin. */
  readonly origin: string
  /** judge_key_variable: custom environment variable name, or null. */
  readonly keyVariable: string | null
}

/** `model: null` means the provider catalog's default model. */
export type ProviderRoute = { readonly model: string | null }
export type Routes = { readonly [P in Provider]: ProviderRoute }

/** `path` is relative to `root`, joined by "/", with no "." or ".." segment; "" is the root itself. */
export type ConfigPath = { readonly root: 'project' | 'home' | 'absolute'; readonly path: string }

export type Settings = {
  readonly stop_gate: { readonly judge: Judge }
  readonly edit_scorecard: { readonly judge: Judge; readonly cadence: (typeof CADENCES)[number] }
  readonly plan_scorecard: { readonly judge: Judge }
  readonly priority_review: {
    readonly minPriority: (typeof PRIORITIES)[number]
    readonly maxReviewers: number
    readonly reviewerModel: ReviewerModel
  }
  readonly stream_rules: {
    readonly interruptMode: (typeof INTERRUPT_MODES)[number]
    readonly repeatMode: (typeof REPEAT_MODES)[number]
    readonly repeatGap: number
    readonly ruleDirs: readonly ConfigPath[]
  }
  readonly judged_rules: { readonly judge: Judge; readonly threshold: number; readonly ruleDirs: readonly ConfigPath[] }
  readonly omfg: { readonly ruleDir: ConfigPath }
  readonly model_tuning: { readonly weight: (typeof WEIGHTS)[number] }
  readonly decision_memory: {
    readonly route: Provider
    readonly routes: Routes
    readonly minPromptLength: number
    readonly consolidateMinutes: number
    readonly injectionTokenLimit: number
  }
  readonly turn_watchdog: {
    readonly interval: number
    readonly route: Provider
    readonly routes: Routes
    readonly minSeverity: Severity
    readonly maxNotes: number
    readonly immuneTurns: number
  }
  readonly ask_model: { readonly defaultRoute: Provider; readonly routes: Routes }
  readonly loop_guard: { readonly limit: number }
  readonly diagrams: {
    readonly engine: (typeof ENGINES)[number]
    readonly d2Layout: (typeof D2_LAYOUTS)[number]
    readonly d2Theme: number
    readonly mermaidPolicy: (typeof MERMAID_POLICIES)[number]
    readonly mermaidExemptPaths: readonly ConfigPath[]
  }
  readonly diagram_check: { readonly checkWrittenFiles: boolean; readonly d2Layout: (typeof D2_LAYOUTS)[number] }
}

export type Off = { readonly enabled: false }
export type FeatureConfig<K extends FeatureId> = Off | ({ readonly enabled: true } & Settings[K])
export type ModpackConfig = { readonly [K in FeatureId]: FeatureConfig<K> }

/** A field that fell back to its default, and why. Never quotes an API key or base URL. */
export type Issue = { readonly key: ConfigKey; readonly message: string; readonly fallback: boolean | number | string }
/** approvedKeyVariables: the key fields whose own env variable key_variables approves. */
export type ParseResult = {
  readonly config: ModpackConfig
  readonly approvedKeyVariables: readonly SecretKey[]
  readonly raw: { readonly [K in ConfigKey]: boolean | number | string }
  readonly issues: readonly Issue[]
}

export type OptionMeta = {
  readonly key: ConfigKey
  readonly type: 'boolean' | 'number' | 'string'
  readonly title: string
  readonly description: string
  readonly default: boolean | number | string
  readonly options?: readonly string[]
}

type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string }
type Field<T> = {
  readonly declared: boolean | number | string
  readonly type: 'boolean' | 'number' | 'string'
  readonly title: string
  readonly description: string
  readonly options?: readonly string[]
  readonly fallback: T
  readonly parse: (raw: unknown) => Parsed<T>
}

const ok = <T>(value: T): Parsed<T> => ({ ok: true, value })
const no = (reason: string): Parsed<never> => ({ ok: false, reason })
const quote = (text: string): string => JSON.stringify(text)
const MAX_ENTRIES = 32

function field<S extends v.GenericSchema>(
  fallback: boolean | number | string,
  schema: S,
  meta: { readonly type: 'boolean' | 'number' | 'string'; readonly title: string; readonly description: string; readonly options?: readonly string[] },
): Field<v.InferOutput<S>> {
  return {
    declared: fallback,
    type: meta.type,
    title: meta.title,
    description: meta.description,
    ...(meta.options === undefined ? {} : { options: meta.options }),
    fallback: v.parse(schema, fallback),
    parse: (raw) => {
      const result = v.safeParse(schema, raw)
      return result.success ? ok(result.output) : no(result.issues[0].message)
    },
  }
}

const toggle = v.boolean('must be on or off')

function choice<const T extends readonly [string, ...string[]]>(options: T) {
  return v.picklist(options, `must be one of: ${options.join(', ')}`)
}

function whole(min: number, max: number) {
  const message = `must be a whole number from ${min} to ${max}`
  return v.pipe(v.number(message), v.integer(message), v.minValue(min, message), v.maxValue(max, message))
}

function text<T>(grammar: (raw: string) => Parsed<T>) {
  return v.pipe(
    v.string('must be text'),
    v.rawTransform<string, T>(({ dataset, addIssue, NEVER }) => {
      const result = grammar(dataset.value)
      if (result.ok) return result.value
      addIssue({ message: result.reason })
      return NEVER
    }),
  )
}

function entries(raw: string, separator: RegExp): readonly string[] {
  return raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/

function modelId(raw: string): Parsed<string> {
  const id = raw.trim()
  return MODEL_ID.test(id) ? ok(id) : no('must be a model id: up to 128 letters, digits and . _ : / @ + -')
}

function catalogModel(raw: string): Parsed<string | null> {
  return raw.trim() === '' ? ok(null) : modelId(raw)
}

export function secret(raw: string): Parsed<Secret | null> {
  const key = raw.trim()
  if (key === '') return ok(null)
  return /^[\x21-\x7e]{1,1024}$/.test(key) ? ok(new Secret(key)) : no('is not a usable key: use printable ASCII with no spaces')
}

function variableName(raw: string): Parsed<string | null> {
  const name = raw.trim()
  if (name === '') return ok(null)
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ? ok(name) : no('must be a variable name: a letter or _, then letters, digits and _')
}

/** Each key field's own environment variable. Approved via key_variables. */
export const KEY_VARIABLES: { readonly [K in SecretKey]: string } = {
  typesafe_key: 'TYPESAFE_API_KEY',
  openrouter_key: 'OPENROUTER_API_KEY',
  minimax_key: 'MINIMAX_API_KEY',
  moonshot_key: 'MOONSHOT_API_KEY',
  zai_key: 'ZAI_API_KEY',
  deepseek_key: 'DEEPSEEK_API_KEY',
}

function approvedVariables(raw: string): Parsed<readonly SecretKey[]> {
  const names = raw.split(/[\s,]+/).filter((name) => name !== '')
  const fields: SecretKey[] = []
  for (const name of names) {
    const matched = SECRET_KEYS.find((key) => KEY_VARIABLES[key] === name)
    if (matched === undefined) return no('must list only these variables, separated by commas: ' + Object.values(KEY_VARIABLES).join(', '))
    if (!fields.includes(matched)) fields.push(matched)
  }
  return ok(fields)
}

function judgeOrigin(raw: string): Parsed<string | null> {
  const textValue = raw.trim()
  if (textValue === '') return ok(null)
  if (!/^[\x21-\x7e]+$/.test(textValue)) return no('must be plain ASCII with no spaces')
  if (!/^https:\/\//i.test(textValue)) return no('must start with https://')
  let url: URL
  try {
    url = new URL(textValue)
  } catch {
    return no('is not a URL')
  }
  if (url.username !== '' || url.password !== '' || url.port !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return no('must be a bare origin, with no user, path, query, fragment or port other than 443')
  }
  const host = url.hostname.replace(/\.$/, '')
  if (host.split('.').some((label) => label === '')) return no('must name a host')
  return ok(`https://${host}`)
}

function configPath(raw: string, isRelativeAllowed: boolean): Parsed<ConfigPath> {
  if (/[\x00-\x1f\x7f]/.test(raw)) return no('has a control character')
  if (raw.includes('\\') || /^[A-Za-z]:/.test(raw)) return no('must be a POSIX path')
  let root: ConfigPath['root']
  let rest: string
  if (raw === '~' || raw.startsWith('~/')) {
    root = 'home'
    rest = raw.slice(1)
  } else if (raw.startsWith('~')) {
    return no('names another user; only ~/ is supported')
  } else if (raw.startsWith('/')) {
    root = 'absolute'
    rest = raw
  } else if (isRelativeAllowed) {
    root = 'project'
    rest = raw
  } else {
    return no('must start with / or ~/')
  }
  const segments: string[] = []
  for (const segment of rest.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') {
      segments.push(segment)
      continue
    }
    if (segments.pop() === undefined) return no('climbs above its root')
  }
  return ok({ root, path: segments.join('/') })
}

function singlePath(raw: string): Parsed<ConfigPath> {
  const textValue = raw.trim()
  return textValue === '' ? no('is empty') : configPath(textValue, true)
}

function pathList(isRelativeAllowed: boolean): (raw: string) => Parsed<readonly ConfigPath[]> {
  return (raw) => {
    const items = entries(raw, /,/)
    if (items.length > MAX_ENTRIES) return no(`lists more than ${MAX_ENTRIES} paths`)
    const paths: ConfigPath[] = []
    for (const item of items) {
      const result = configPath(item, isRelativeAllowed)
      if (!result.ok) return no(`entry ${quote(item)} ${result.reason}`)
      paths.push(result.value)
    }
    return ok(paths)
  }
}

const boolMeta = (title: string, description: string) => ({ type: 'boolean' as const, title, description })
const numMeta = (title: string, description: string) => ({ type: 'number' as const, title, description })
const strMeta = (title: string, description: string, options?: readonly string[]) => ({
  type: 'string' as const,
  title,
  description,
  ...(options === undefined ? {} : { options }),
})

const DECLARED = {
  stop_gate: field(false, toggle, boolMeta('Stop gate', 'Review the finished turn with the judge, and block once when it finds a clear defect.')),
  judge_backend: field('typesafe', choice(BACKENDS), strMeta('Judge · backend', 'Where judge reviews go: TypeSafe System One or OpenRouter Decisions.', BACKENDS)),
  judge_model: field('jev-1.14.0', text(modelId), strMeta('Judge · model', 'Pinned judge model id. Thresholds are tuned to jev-1.14.0.')),
  judge_base_url: field('', text(judgeOrigin), strMeta('Judge · base URL', 'Empty uses the backend default origin: https://api.typesafe.ai or https://openrouter.ai.')),
  judge_key_variable: field('', text(variableName), strMeta('Judge · key variable', 'Environment variable holding the judge key; checked before the backend default variable.')),
  key_variables: field('', text(approvedVariables), strMeta('Keys · approved variables', 'Comma-separated env vars the pack may read: TYPESAFE_API_KEY, OPENROUTER_API_KEY, MINIMAX_API_KEY, MOONSHOT_API_KEY, ZAI_API_KEY, DEEPSEEK_API_KEY.')),
  edit_scorecard: field(false, toggle, boolMeta('Edit scorecard', 'Score edits with the judge and show the scorecard as advice.')),
  edit_scorecard_cadence: field('each-edit', choice(CADENCES), strMeta('Edit scorecard · cadence', 'Score before each edit, or once when the invocation ends.', CADENCES)),
  plan_scorecard: field(false, toggle, boolMeta('Plan scorecard', 'Score an approved plan after exit_plan_mode, as advice for the next step.')),
  priority_review: field(false, toggle, boolMeta('Priority review', 'Enable /prio-review: read-only reviewers rank findings P0 to P3 and give a verdict.')),
  priority_review_min_priority: field('P3', choice(PRIORITIES), strMeta('Priority review · min priority', 'Lowest priority to report. P3 reports every finding.', PRIORITIES)),
  priority_review_max_reviewers: field(16, whole(1, 16), numMeta('Priority review · max reviewers', 'Most reviewers in one review, from 1 to 16.')),
  priority_review_reviewer_model: field('inherit', choice(REVIEWER_MODELS), strMeta('Priority review · reviewer model', 'Antigravity model tier reviewers run on.', REVIEWER_MODELS)),
  stream_rules: field(false, toggle, boolMeta('Stream rules', 'Check tool calls against rule files and remind the model of broken rules in replies.')),
  stream_rules_interrupt_mode: field('tool-only', choice(INTERRUPT_MODES), strMeta('Stream rules · interrupt mode', 'tool-only denies tool calls breaking a rule; never only reminds.', INTERRUPT_MODES)),
  stream_rules_repeat_mode: field('once', choice(REPEAT_MODES), strMeta('Stream rules · repeat mode', 'A rule fires once per conversation, or again after the repeat gap.', REPEAT_MODES)),
  stream_rules_repeat_gap: field(10, whole(1, 1000), numMeta('Stream rules · repeat gap', 'In after-gap mode, turns/requests before a rule fires again, from 1 to 1000.')),
  rules_dirs: field('.agents/rules, ~/.agents/rules', text(pathList(true)), strMeta('Rules · folders', 'Rule folders separated by commas: project-relative, ~/..., or /...')),
  judged_rules: field(false, toggle, boolMeta('Judged rules', 'Ask the judge each rule that has a question; yes becomes a warning.')),
  judged_rules_threshold: field(
    0.7,
    v.pipe(
      v.number('must be a number above 0 and at most 1'),
      v.check((n) => n > 0 && n <= 1, 'must be a number above 0 and at most 1'),
    ),
    numMeta('Judged rules · threshold', 'Judge probability at which a rule counts as broken, above 0 and at most 1.'),
  ),
  omfg: field(false, toggle, boolMeta('/omfg', 'Enable /omfg to turn a complaint into a validated rule file after confirmation.')),
  omfg_rule_dir: field('.agents/rules', text(singlePath), strMeta('/omfg · rule folder', 'Folder /omfg writes rules to: project-relative, ~/..., or /...')),
  model_tuning: field(false, toggle, boolMeta('Model tuning', 'Inject a system prompt section tuned to the active model tier at session start.')),
  model_tuning_weight: field('auto', choice(WEIGHTS), strMeta('Model tuning · weight', 'auto picks the weight from the model id; others fix it.', WEIGHTS)),
  decision_memory: field(false, toggle, boolMeta('Decision memory', 'Extract project decisions from prompts and inject them into new sessions.')),
  decision_memory_route: field('openrouter', choice(PROVIDERS), strMeta('Decision memory · route', 'External provider route used for extraction and consolidation.', PROVIDERS)),
  decision_memory_min_prompt_length: field(16, whole(1, 10_000), numMeta('Decision memory · min prompt length', 'Shortest prompt in characters worth reading for decisions.')),
  decision_memory_consolidate_minutes: field(5, whole(1, 1440), numMeta('Decision memory · consolidate minutes', 'Minutes between consolidation runs, from 1 to 1440.')),
  decision_memory_injection_token_limit: field(15_000, whole(100, 50_000), numMeta('Decision memory · injection token limit', 'Most tokens of decisions injected at session start.')),
  routes_minimax_model: field('', text(catalogModel), strMeta('Routes · MiniMax model', 'MiniMax model id. Empty uses the catalog default.')),
  routes_moonshot_model: field('', text(catalogModel), strMeta('Routes · Moonshot model', 'Moonshot (Kimi) model id. Empty uses the catalog default.')),
  routes_zai_model: field('', text(catalogModel), strMeta('Routes · Z.ai model', 'Z.ai (GLM) model id. Empty uses the catalog default.')),
  routes_deepseek_model: field('', text(catalogModel), strMeta('Routes · DeepSeek model', 'DeepSeek model id. Empty uses the catalog default.')),
  routes_openrouter_model: field('', text(catalogModel), strMeta('Routes · OpenRouter model', 'OpenRouter model id. Empty uses the catalog default.')),
  turn_watchdog: field(false, toggle, boolMeta('Turn watchdog', 'Review recent turns on a configured route and inject nit/concern/blocker notes.')),
  turn_watchdog_interval: field(1, whole(1, 100), numMeta('Watchdog · interval', 'Review after every Nth completed turn, from 1 to 100.')),
  turn_watchdog_route: field('openrouter', choice(PROVIDERS), strMeta('Watchdog · route', 'External provider route used for automated watchdog reviews.', PROVIDERS)),
  turn_watchdog_min_severity: field('concern', choice(SEVERITIES), strMeta('Watchdog · min severity', 'Lowest severity of note to surface.', SEVERITIES)),
  turn_watchdog_max_notes: field(4, whole(1, 32), numMeta('Watchdog · max notes', 'Most notes below blocker per review, from 1 to 32.')),
  turn_watchdog_immune_turns: field(3, whole(0, 100), numMeta('Watchdog · immune turns', 'Cooldown turns after a blocker before another blocker forces continuation, from 0 to 100.')),
  ask_model: field(false, toggle, boolMeta('Ask model', 'Enable the ask_model MCP tool to query external models.')),
  ask_model_default_route: field('openrouter', choice(PROVIDERS), strMeta('Ask model · default route', 'Provider ask_model uses when a call names none.', PROVIDERS)),
  loop_guard: field(false, toggle, boolMeta('Loop guard', 'Refuse an exact tool call that repeats more times in a row than the limit.')),
  loop_guard_limit: field(4, whole(1, 100), numMeta('Loop guard · limit', 'Identical calls in a row allowed before the next is refused, from 1 to 100.')),
  diagrams: field(false, toggle, boolMeta('Diagrams', 'Steer toward D2/nomnoml, block Mermaid writes, and request Mermaid redraws.')),
  diagrams_default_engine: field('d2', choice(ENGINES), strMeta('Diagrams · default engine', 'The diagram engine the model is asked to use first.', ENGINES)),
  diagrams_d2_layout: field('dagre', choice(D2_LAYOUTS), strMeta('Diagrams · D2 layout', 'Layout engine for D2.', D2_LAYOUTS)),
  diagrams_d2_theme: field(0, whole(0, 999), numMeta('Diagrams · D2 theme', 'D2 theme id. 0 is D2 default theme.')),
  diagrams_mermaid_policy: field('block', choice(MERMAID_POLICIES), strMeta('Diagrams · Mermaid policy', 'block refuses Mermaid writes; steer only asks for D2 or nomnoml.', MERMAID_POLICIES)),
  diagrams_mermaid_exempt_paths: field('', text(pathList(false)), strMeta('Diagrams · Mermaid exempt paths', 'Comma-separated paths where Mermaid may be written, starting with ~/ or /.')),
  diagram_check: field(false, toggle, boolMeta('Diagram check', 'Enable check_diagram MCP tool. Requires Diagrams on.')),
  diagram_check_written_files: field(false, toggle, boolMeta('Diagram check · check written files', 'Refuse a write to .d2 or .nomnoml that fails validation.')),
} satisfies { readonly [K in ConfigKey]: Field<unknown> }

type Values = { readonly [K in ConfigKey]: (typeof DECLARED)[K]['fallback'] }
const FIELDS: { readonly [K in ConfigKey]: Field<Values[K]> } = DECLARED
const OFF: Off = { enabled: false }

/** Canonical option metadata in feature-table order (for /modpack and drift checks). */
export const OPTION_META: readonly OptionMeta[] = (() => {
  const seenGroups = new Set<string>()
  const keys: ConfigKey[] = []
  for (const feature of FEATURES) {
    keys.push(feature.id, ...feature.settings)
    for (const group of feature.groups) {
      if (seenGroups.has(group)) continue
      seenGroups.add(group)
      keys.push(...GROUPS[group].settings)
    }
  }
  return keys.map((key) => {
    const spec = DECLARED[key]
    const options = 'options' in spec ? spec.options : undefined
    return {
      key,
      type: spec.type,
      title: spec.title,
      description: spec.description,
      default: spec.declared,
      ...(options === undefined ? {} : { options }),
    }
  })
})()

export const CONFIG_KEYS: readonly ConfigKey[] = OPTION_META.map((item) => item.key)

/** Reads options into a typed ModpackConfig. Missing values take defaults; invalid ones take defaults and add issues. Never throws. */
export function parse(options: Readonly<Record<string, unknown>>): ParseResult {
  const issues: Issue[] = []
  const rawValues: Record<string, boolean | number | string> = {}
  const read = <K extends ConfigKey>(key: K): Values[K] => {
    const spec = FIELDS[key]
    const raw = options[key]
    if (raw === undefined) {
      rawValues[key] = spec.declared
      return spec.fallback
    }
    const result = spec.parse(raw)
    if (result.ok) {
      rawValues[key] = typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'string' ? raw : spec.declared
      return result.value
    }
    issues.push({ key, message: result.reason, fallback: spec.declared })
    rawValues[key] = spec.declared
    return spec.fallback
  }

  const enabled = new Map<FeatureId, boolean>(FEATURES.map((feature) => [feature.id, read(feature.id)]))
  for (const feature of FEATURES) {
    if (feature.needs !== null && enabled.get(feature.needs) !== true) enabled.set(feature.id, false)
  }

  const backend = read('judge_backend')
  const origin = read('judge_base_url') ?? JUDGE_ORIGINS[backend]
  const judge: Judge = { backend, model: read('judge_model'), origin, keyVariable: read('judge_key_variable') }
  const routes: Routes = {
    minimax: { model: read('routes_minimax_model') },
    moonshot: { model: read('routes_moonshot_model') },
    zai: { model: read('routes_zai_model') },
    deepseek: { model: read('routes_deepseek_model') },
    openrouter: { model: read('routes_openrouter_model') },
  }
  const ruleDirs = read('rules_dirs')

  const settings: Settings = {
    stop_gate: { judge },
    edit_scorecard: { judge, cadence: read('edit_scorecard_cadence') },
    plan_scorecard: { judge },
    priority_review: {
      minPriority: read('priority_review_min_priority'),
      maxReviewers: read('priority_review_max_reviewers'),
      reviewerModel: read('priority_review_reviewer_model'),
    },
    stream_rules: {
      interruptMode: read('stream_rules_interrupt_mode'),
      repeatMode: read('stream_rules_repeat_mode'),
      repeatGap: read('stream_rules_repeat_gap'),
      ruleDirs,
    },
    judged_rules: { judge, threshold: read('judged_rules_threshold'), ruleDirs },
    omfg: { ruleDir: read('omfg_rule_dir') },
    model_tuning: { weight: read('model_tuning_weight') },
    decision_memory: {
      route: read('decision_memory_route'),
      routes,
      minPromptLength: read('decision_memory_min_prompt_length'),
      consolidateMinutes: read('decision_memory_consolidate_minutes'),
      injectionTokenLimit: read('decision_memory_injection_token_limit'),
    },
    turn_watchdog: {
      interval: read('turn_watchdog_interval'),
      route: read('turn_watchdog_route'),
      routes,
      minSeverity: read('turn_watchdog_min_severity'),
      maxNotes: read('turn_watchdog_max_notes'),
      immuneTurns: read('turn_watchdog_immune_turns'),
    },
    ask_model: { defaultRoute: read('ask_model_default_route'), routes },
    loop_guard: { limit: read('loop_guard_limit') },
    diagrams: {
      engine: read('diagrams_default_engine'),
      d2Layout: read('diagrams_d2_layout'),
      d2Theme: read('diagrams_d2_theme'),
      mermaidPolicy: read('diagrams_mermaid_policy'),
      mermaidExemptPaths: read('diagrams_mermaid_exempt_paths'),
    },
    diagram_check: { checkWrittenFiles: read('diagram_check_written_files'), d2Layout: read('diagrams_d2_layout') },
  }

  const pick = <K extends FeatureId>(id: K): FeatureConfig<K> =>
    enabled.get(id) === true ? { enabled: true, ...settings[id] } : OFF

  const config: ModpackConfig = {
    stop_gate: pick('stop_gate'),
    edit_scorecard: pick('edit_scorecard'),
    plan_scorecard: pick('plan_scorecard'),
    priority_review: pick('priority_review'),
    stream_rules: pick('stream_rules'),
    judged_rules: pick('judged_rules'),
    omfg: pick('omfg'),
    model_tuning: pick('model_tuning'),
    decision_memory: pick('decision_memory'),
    turn_watchdog: pick('turn_watchdog'),
    ask_model: pick('ask_model'),
    loop_guard: pick('loop_guard'),
    diagrams: pick('diagrams'),
    diagram_check: pick('diagram_check'),
  }
  const approvedKeyVariables = read('key_variables')
  const typedRaw: { readonly [K in ConfigKey]: boolean | number | string } = {
    stop_gate: Boolean(rawValues['stop_gate']),
    judge_backend: String(rawValues['judge_backend']),
    judge_model: String(rawValues['judge_model']),
    judge_base_url: String(rawValues['judge_base_url']),
    judge_key_variable: String(rawValues['judge_key_variable']),
    key_variables: String(rawValues['key_variables']),
    edit_scorecard: Boolean(rawValues['edit_scorecard']),
    edit_scorecard_cadence: String(rawValues['edit_scorecard_cadence']),
    plan_scorecard: Boolean(rawValues['plan_scorecard']),
    priority_review: Boolean(rawValues['priority_review']),
    priority_review_min_priority: String(rawValues['priority_review_min_priority']),
    priority_review_max_reviewers: Number(rawValues['priority_review_max_reviewers']),
    priority_review_reviewer_model: String(rawValues['priority_review_reviewer_model']),
    stream_rules: Boolean(rawValues['stream_rules']),
    stream_rules_interrupt_mode: String(rawValues['stream_rules_interrupt_mode']),
    stream_rules_repeat_mode: String(rawValues['stream_rules_repeat_mode']),
    stream_rules_repeat_gap: Number(rawValues['stream_rules_repeat_gap']),
    rules_dirs: String(rawValues['rules_dirs']),
    judged_rules: Boolean(rawValues['judged_rules']),
    judged_rules_threshold: Number(rawValues['judged_rules_threshold']),
    omfg: Boolean(rawValues['omfg']),
    omfg_rule_dir: String(rawValues['omfg_rule_dir']),
    model_tuning: Boolean(rawValues['model_tuning']),
    model_tuning_weight: String(rawValues['model_tuning_weight']),
    decision_memory: Boolean(rawValues['decision_memory']),
    decision_memory_route: String(rawValues['decision_memory_route']),
    decision_memory_min_prompt_length: Number(rawValues['decision_memory_min_prompt_length']),
    decision_memory_consolidate_minutes: Number(rawValues['decision_memory_consolidate_minutes']),
    decision_memory_injection_token_limit: Number(rawValues['decision_memory_injection_token_limit']),
    routes_minimax_model: String(rawValues['routes_minimax_model']),
    routes_moonshot_model: String(rawValues['routes_moonshot_model']),
    routes_zai_model: String(rawValues['routes_zai_model']),
    routes_deepseek_model: String(rawValues['routes_deepseek_model']),
    routes_openrouter_model: String(rawValues['routes_openrouter_model']),
    turn_watchdog: Boolean(rawValues['turn_watchdog']),
    turn_watchdog_interval: Number(rawValues['turn_watchdog_interval']),
    turn_watchdog_route: String(rawValues['turn_watchdog_route']),
    turn_watchdog_min_severity: String(rawValues['turn_watchdog_min_severity']),
    turn_watchdog_max_notes: Number(rawValues['turn_watchdog_max_notes']),
    turn_watchdog_immune_turns: Number(rawValues['turn_watchdog_immune_turns']),
    ask_model: Boolean(rawValues['ask_model']),
    ask_model_default_route: String(rawValues['ask_model_default_route']),
    loop_guard: Boolean(rawValues['loop_guard']),
    loop_guard_limit: Number(rawValues['loop_guard_limit']),
    diagrams: Boolean(rawValues['diagrams']),
    diagrams_default_engine: String(rawValues['diagrams_default_engine']),
    diagrams_d2_layout: String(rawValues['diagrams_d2_layout']),
    diagrams_d2_theme: Number(rawValues['diagrams_d2_theme']),
    diagrams_mermaid_policy: String(rawValues['diagrams_mermaid_policy']),
    diagrams_mermaid_exempt_paths: String(rawValues['diagrams_mermaid_exempt_paths']),
    diagram_check: Boolean(rawValues['diagram_check']),
    diagram_check_written_files: Boolean(rawValues['diagram_check_written_files']),
  }
  return { config, approvedKeyVariables, raw: typedRaw, issues }
}

export function isConfigKey(key: string): key is ConfigKey {
  return Object.hasOwn(DECLARED, key)
}

/** True if `key` is an env-backed secret key identifier that must never be persisted to config.json. */
export function isSecretKey(key: string): key is SecretKey {
  return (SECRET_KEYS as readonly string[]).includes(key)
}

/** Why config update should refuse `value` for `key`, or undefined when valid. */
export function refusal(options: Readonly<Record<string, unknown>>, key: string, value: unknown): string | undefined {
  if (isSecretKey(key)) {
    return `${key} is never saved to config.json; set ${KEY_VARIABLES[key]} in your environment and approve it in key_variables`
  }
  if (!isConfigKey(key)) return `unknown config key ${JSON.stringify(key)}`
  const { config, issues } = parse({ ...options, [key]: value })
  const issue = issues.find((item) => item.key === key)
  if (issue !== undefined) return issue.message
  const needs = FEATURES.find((feature) => feature.id === key)?.needs ?? null
  if (needs === null || value !== true || config[needs].enabled) return undefined
  return `needs ${FEATURES.find((feature) => feature.id === needs)?.label ?? needs} on`
}

/** Returns true when every feature switch is off. */
export function isAllOff(config: ModpackConfig): boolean {
  return FEATURES.every((feature) => !config[feature.id].enabled)
}
