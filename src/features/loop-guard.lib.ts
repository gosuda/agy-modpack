import { stripToolLabel } from '../core/tools'

export const MAX_KEYS = 32
export const MAX_DEPTH = 256

export class TooDeep extends Error {
  override readonly name: string = 'TooDeep'

  constructor() {
    super('nested deeper than ' + MAX_DEPTH + ' objects and arrays')
  }
}

export function canonical(value: unknown): string {
  return canonicalAt(value, 0)
}

function canonicalAt(value: unknown, outer: number): string {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'null'
  if (outer >= MAX_DEPTH) throw new TooDeep()
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value
    return '[' + items.map((item) => canonicalAt(item, outer + 1)).join(',') + ']'
  }
  const entries: [string, unknown][] = Object.entries(value)
  const fields = entries
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => JSON.stringify(key) + ':' + canonicalAt(item, outer + 1))
  return '{' + fields.join(',') + '}'
}

function fingerprint(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

export function callKey(tool: string, args: Readonly<Record<string, unknown>>): string {
  const stripped = stripToolLabel(tool, args)
  return fingerprint(tool.toLowerCase() + '\n' + canonical(stripped))
}

export function refusal(tool: string, limit: number): string {
  return 'Refused by the loop guard: this exact ' + tool + ' call already ran ' + limit + ' times in a row. Change your approach instead of repeating it.'
}

export class LoopGuard {
  readonly #limit: number
  readonly #counts: Map<string, number>

  constructor(limit: number, initial: readonly (readonly [string, number])[] = []) {
    this.#limit = limit
    this.#counts = new Map(initial.slice(-MAX_KEYS))
  }

  admit(key: string): boolean {
    const count = this.#counts.get(key) ?? 0
    const isAdmitted = count < this.#limit
    this.#counts.delete(key)
    this.#counts.set(key, isAdmitted ? count + 1 : count)
    const oldestKey = this.#counts.keys().next()
    if (this.#counts.size > MAX_KEYS && oldestKey.done !== true) this.#counts.delete(oldestKey.value)
    return isAdmitted
  }

  succeeded(key: string): void {
    const count = this.#counts.get(key)
    this.#counts.clear()
    if (count !== undefined) this.#counts.set(key, count)
  }

  reset(): void {
    this.#counts.clear()
  }

  entries(): readonly (readonly [string, number])[] {
    return [...this.#counts.entries()]
  }
}
