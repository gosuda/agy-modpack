import { KEY_VARIABLES, secret, type JudgeBackend, type Provider, type Secret } from './config'
import type { SecretKey } from './features'

/** What a variable read resolved to: unnamed, unset/empty, a valid secret, or failed validation. */
export type KeyRead =
  | { readonly kind: 'unnamed' }
  | { readonly kind: 'unset' }
  | { readonly kind: 'set'; readonly key: Secret }
  | { readonly kind: 'failed'; readonly reason: string }

export const KEY_VARIABLE_LABEL = 'JUDGE_KEY_VARIABLE'
export { KEY_VARIABLES } from './config'

export type EnvSource = { readonly get: (name: string) => string | undefined }

export const PROCESS_ENV: EnvSource = {
  get: (name: string) => process.env[name],
}

export class KeyVariable {
  readonly name: string | null
  #read: KeyRead | null

  constructor(name: string | null) {
    this.name = name
    this.#read = name === null ? { kind: 'unnamed' } : null
  }

  get read(): KeyRead | null {
    return this.#read
  }

  get key(): Secret | null {
    return this.#read?.kind === 'set' ? this.#read.key : null
  }

  resolve(read: () => KeyRead): KeyRead {
    if (this.#read !== null) return this.#read
    this.#read = read()
    return this.#read
  }
}

export function readKeyVariable(envSource: EnvSource, variable: KeyVariable): KeyRead {
  const { name } = variable
  if (name === null) return { kind: 'unnamed' }
  return variable.resolve(() => {
    const raw = envSource.get(name)
    if (raw === undefined || raw.trim() === '') return { kind: 'unset' }
    const parsed = secret(raw)
    if (!parsed.ok) return { kind: 'failed', reason: '$' + name + ' ' + parsed.reason }
    return parsed.value === null ? { kind: 'unset' } : { kind: 'set', key: parsed.value }
  })
}

export type LabelledVariable = { readonly label: string; readonly variable: KeyVariable }

/**
 * Reads ONLY keys from environment variables explicitly approved via
 * `key_variables` or named in `judge_key_variable`.
 */
export class EnvKeys {
  readonly judge: KeyVariable
  readonly #fields: ReadonlyMap<SecretKey, KeyVariable>

  constructor(fields: readonly SecretKey[], judgeName: string | null) {
    this.judge = new KeyVariable(judgeName)
    this.#fields = new Map(fields.map((field) => [field, new KeyVariable(KEY_VARIABLES[field])]))
  }

  variable(field: SecretKey): KeyVariable | null {
    return this.#fields.get(field) ?? null
  }

  key(field: SecretKey): Secret | null {
    return this.#fields.get(field)?.key ?? null
  }

  get all(): readonly LabelledVariable[] {
    const fields = [...this.#fields.values()].map((variable) => ({ label: variable.name ?? '', variable }))
    return this.judge.name === null ? fields : [...fields, { label: KEY_VARIABLE_LABEL, variable: this.judge }]
  }
}

export function readEnvKeys(envSource: EnvSource, env: EnvKeys): void {
  for (const { variable } of env.all) readKeyVariable(envSource, variable)
}

export const ROUTE_KEY_FIELDS: { readonly [P in Provider]: SecretKey } = {
  minimax: 'minimax_key',
  moonshot: 'moonshot_key',
  zai: 'zai_key',
  deepseek: 'deepseek_key',
  openrouter: 'openrouter_key',
}

export const JUDGE_KEY_FIELDS: { readonly [B in JudgeBackend]: SecretKey } = {
  typesafe: 'typesafe_key',
  openrouter: 'openrouter_key',
}

export function howToSet(env: EnvKeys, field: SecretKey): string {
  const name = KEY_VARIABLES[field]
  return 'set ' + name + (env.variable(field) === null ? ' and approve it in key_variables (/modpack)' : ' in your environment')
}
