import { RE2JS } from '../../vendor/re2js/index.js'
import { SECRET_KEYS } from './features'
import type { EnvKeys } from './key-variable'

/** One known key or token format. */
export type Format = { readonly label: string; readonly pattern: RE2JS; readonly group: 0 | 1 }

/** Where a match starts and ends in a text. */
export type Span = readonly [start: number, end: number]

const redacted = (label: string): string => `⟦SECRET:${label}:REDACTED⟧`
const format = (label: string, source: string): Format => {
  const pattern = RE2JS.compile(source)
  return { label, pattern, group: pattern.groupCount() > 0 ? 1 : 0 }
}

const LEFT = String.raw`(?:^|[^A-Za-z0-9_]|\\[nrt]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2})`
const LINE = String.raw`[A-Za-z0-9+/=]+(?:\r?\n|(?:\\r)?\\n)`
const BEGIN = String.raw`-----BEGIN[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----`
const END = String.raw`-----END[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?-----`

export const FORMATS: readonly Format[] = [
  format('PRIVATE_KEY', `${BEGIN}(?:[\\s\\S]*?${END}|[\\s\\S]*)|(?:${LINE})*[A-Za-z0-9+/=]*${END}`),
  format('BEARER_TOKEN', `(?i)${LEFT}bearer(?:[ \\t]|%20)+([A-Za-z0-9._~+/-]{16,}=*)`),
  format('ANTHROPIC_KEY', `${LEFT}(sk-ant-[A-Za-z0-9_-]{20,})`),
  format('API_KEY', `${LEFT}(sk-[A-Za-z0-9_-]{20,})`),
  format('GITHUB_TOKEN', 'gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}'),
  format('AWS_ACCESS_KEY', '(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}'),
]

/** The non-empty spans of a group of the pattern's matches in the text, in order. */
export function spans(text: string, pattern: RE2JS, group: 0 | 1): readonly Span[] {
  if (!pattern.test(text)) return []
  const found: Span[] = []
  const matcher = pattern.matcher(text)
  while (matcher.find()) {
    const start = matcher.start(group)
    const end = matcher.end(group)
    if (start >= 0 && end > start) found.push([start, end])
  }
  return found
}

function redact(text: string, { label, pattern, group }: Format): string {
  let sent = ''
  let at = 0
  for (const [start, end] of spans(text, pattern, group)) {
    sent += text.slice(at, start) + redacted(label)
    at = end
  }
  return sent + text.slice(at)
}

function redactFormats(text: string): string {
  let current = text
  for (;;) {
    const next = FORMATS.reduce(redact, current)
    if (next === current) return current
    current = next
  }
}

type OwnKey = { readonly value: string; readonly placeholder: string }

/**
 * The single outbound gate for every text leaving the machine to the judge
 * or a configured external provider route.
 */
export class Outbound {
  readonly #keys: readonly OwnKey[]
  readonly #env: EnvKeys | null

  constructor(options: Readonly<Record<string, unknown>>, env: EnvKeys | null = null) {
    this.#env = env
    const keys: OwnKey[] = []
    for (const key of SECRET_KEYS) {
      const raw = options[key]
      const value = typeof raw === 'string' ? raw.trim() : ''
      if (value !== '') keys.push({ value, placeholder: redacted(key.toUpperCase()) })
    }
    this.#keys = keys.sort((a, b) => b.value.length - a.value.length)
  }

  redact(text: string): string {
    const fromEnv = (this.#env?.all ?? []).flatMap(({ label, variable }) => {
      const { key } = variable
      return key === null ? [] : [{ value: key.reveal(), placeholder: redacted(label) }]
    })
    const keys = fromEnv.length === 0 ? this.#keys : [...this.#keys, ...fromEnv].sort((a, b) => b.value.length - a.value.length)
    const withoutKeys = keys.reduce((current, key) => current.split(key.value).join(key.placeholder), text)
    return redactFormats(withoutKeys)
  }
}
