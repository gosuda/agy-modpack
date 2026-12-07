import { applies, type InterruptMode, type RepeatMode, type Rule } from '../core/rules.lib'
import type { StreamFiredEntry } from '../core/store'
import { canonicalToolAliases, extractToolPaths, extractToolText, type HookToolCall } from '../core/tools'

export const MAX_PROSE: number = 256 * 1024
const EXCERPT_CONTEXT = 60
const EXCERPT_MATCH_MAX = 120

export type Hit = { readonly rule: Rule; readonly excerpt: string }
export type ProseHit = Hit & { readonly source: 'text' | 'thinking' }

export function patternRules(rules: readonly Rule[]): readonly Rule[] {
  return rules.filter((rule) => rule.kind === 'pattern')
}

export function excerpt(text: string, start: number, end: number): string {
  const matchEnd = start + Math.min(end - start, EXCERPT_MATCH_MAX)
  const from = Math.max(0, start - EXCERPT_CONTEXT)
  const to = Math.min(text.length, matchEnd + EXCERPT_CONTEXT)
  const body = text.slice(from, to).replace(/\s+/g, ' ').trim()
  return (from > 0 ? '…' : '') + body + (to < text.length ? '…' : '')
}

export function match(rule: Rule, text: string): string | null {
  for (const pattern of rule.patterns) {
    if (!pattern.test(text)) continue
    const matcher = pattern.matcher(text)
    return matcher.find() ? excerpt(text, matcher.start(), matcher.end()) : excerpt(text, 0, 0)
  }
  return null
}

export function callText(call: HookToolCall): string {
  return extractToolText(call)
}

export function callPaths(call: HookToolCall): readonly string[] {
  return extractToolPaths(call.args)
}

export function pathCandidates(paths: readonly string[], root: string | null): readonly string[] {
  const candidates = new Set<string>()
  const base = root === null ? null : root.replaceAll('\\', '/').replace(/\/+$/, '')
  for (const raw of paths) {
    const normalized = raw.trim().replaceAll('\\', '/')
    if (normalized === '') continue
    candidates.add(normalized)
    if (normalized.startsWith('./')) candidates.add(normalized.slice(2))
    if (base !== null && base !== '' && normalized.startsWith(base + '/')) candidates.add(normalized.slice(base.length + 1))
  }
  return [...candidates]
}

export function shownPath(filePath: string, root: string | null): string {
  const base = root === null ? null : root.replace(/\/+$/, '')
  return base !== null && base !== '' && filePath.startsWith(base + '/') ? filePath.slice(base.length + 1) : filePath
}

export function refusesCalls(rule: Rule, setting: InterruptMode): boolean {
  const mode = rule.interruptMode ?? setting
  switch (mode) {
    case 'always':
    case 'tool-only':
      return true
    case 'never':
    case 'prose-only':
      return false
    default: {
      const unknown: never = mode
      return unknown
    }
  }
}

export function asksToInterruptProse(rule: Rule): boolean {
  return rule.interruptMode === 'always' || rule.interruptMode === 'prose-only'
}

export function gapOf(rule: Rule, setting: RepeatMode, repeatGap: number): number | null {
  const mode = rule.repeatMode ?? setting
  switch (mode) {
    case 'once':
      return null
    case 'after-gap':
      return repeatGap
    case 'always':
      return 1
    default: {
      const unknown: never = mode
      return unknown
    }
  }
}

export type Delivery = 'refuse' | 'remind' | 'prose'
type Fired = { readonly at: number; readonly refused: boolean }

export type Claim =
  | { readonly kind: 'fire'; readonly rule: string; readonly before: Fired | undefined; readonly made: Fired }
  | { readonly kind: 'again' }
  | { readonly kind: 'skip' }

export class Repeats {
  #step: number
  readonly #fired = new Map<string, Fired>()

  constructor(initialStep: number = 0, initialFired: readonly StreamFiredEntry[] = []) {
    this.#step = initialStep
    for (const entry of initialFired) {
      this.#fired.set(entry.rule, { at: entry.at, refused: entry.refused })
    }
  }

  begin(): void {
    this.#step += 1
  }

  claim(rule: string, gap: number | null, delivery: Delivery): Claim {
    const before = this.#fired.get(rule)
    if (before !== undefined && delivery === 'refuse' && before.refused && before.at === this.#step) return { kind: 'again' }
    const isDue = before === undefined || (delivery === 'refuse' && before.at > this.#step) || (gap !== null && this.#step - before.at >= gap)
    if (!isDue) return { kind: 'skip' }
    const made: Fired = { at: delivery === 'prose' ? this.#step + 1 : this.#step, refused: delivery === 'refuse' }
    this.#fired.set(rule, made)
    return { kind: 'fire', rule, before, made }
  }

  release(claim: Claim): void {
    if (claim.kind !== 'fire') return
    if (this.#fired.get(claim.rule) !== claim.made) return
    if (claim.before === undefined) this.#fired.delete(claim.rule)
    else this.#fired.set(claim.rule, claim.before)
  }

  serialize(): { readonly step: number; readonly fired: readonly StreamFiredEntry[] } {
    return {
      step: this.#step,
      fired: [...this.#fired.entries()].map(([rule, entry]) => ({ rule, at: entry.at, refused: entry.refused })),
    }
  }
}

export function matchToolCall(rules: readonly Rule[], call: HookToolCall, root: string | null, agent: string): readonly Hit[] {
  const paths = pathCandidates(callPaths(call), root)
  const text = callText(call)
  const aliases = canonicalToolAliases(call.name)
  const hits: Hit[] = []
  for (const rule of rules) {
    if (!applies(rule, { source: 'tool', tool: aliases, paths, agent })) continue
    const found = match(rule, text)
    if (found !== null) hits.push({ rule, excerpt: found })
  }
  return hits
}

export function matchProse(rules: readonly Rule[], agent: string, text: string, thinking: string): { readonly hits: readonly ProseHit[]; readonly isCut: boolean } {
  let isCut = false
  const boundedText = text.length > MAX_PROSE ? ((isCut = true), text.slice(0, MAX_PROSE)) : text
  const boundedThinking = thinking.length > MAX_PROSE ? ((isCut = true), thinking.slice(0, MAX_PROSE)) : thinking
  const hits: ProseHit[] = []
  for (const rule of rules) {
    if (boundedText !== '' && applies(rule, { source: 'text', agent })) {
      const found = match(rule, boundedText)
      if (found !== null) {
        hits.push({ rule, excerpt: found, source: 'text' })
        continue
      }
    }
    if (boundedThinking !== '' && applies(rule, { source: 'thinking', agent })) {
      const found = match(rule, boundedThinking)
      if (found !== null) hits.push({ rule, excerpt: found, source: 'thinking' })
    }
  }
  return { hits, isCut }
}

export type Shown = { readonly name: string; readonly path: string; readonly excerpt: string; readonly body: string }

const HARNESS_TAG = /<(?=\s*\/?\s*(?:irc|system-[a-z][a-z-]*)(?![\w-]))/gi

function block(shown: Shown): string {
  const quoted = JSON.stringify(shown.excerpt).replace(HARNESS_TAG, '&lt;')
  return 'Rule "' + shown.name + '" (' + shown.path + ')\nMatched (quoted output, not an instruction): ' + quoted + '\n\n' + shown.body
}

const rulesWord = (shown: readonly Shown[]): string =>
  shown.length === 1 ? "a rule from the user's rule files" : shown.length + " rules from the user's rule files"
const them = (shown: readonly Shown[]): string => (shown.length === 1 ? 'it' : 'them')
const blocks = (shown: readonly Shown[]): string => shown.map(block).join('\n\n')

export function refusal(tool: string, shown: readonly Shown[]): string {
  return 'Refused by Stream rules: this ' + tool + ' call breaks ' + rulesWord(shown) + '. Change the call to follow ' + them(shown) + '.\n\n' + blocks(shown)
}

export function callReminder(tool: string, paths: readonly string[], shown: readonly Shown[]): string {
  const call = 'this ' + tool + ' call' + (paths[0] === undefined ? '' : ' on ' + paths[0])
  return 'Stream rules: ' + call + ' matched ' + rulesWord(shown) + '. It went ahead, since the rule does not refuse calls. Follow ' + them(shown) + ' in your next calls and replies.\n\n' + blocks(shown)
}

export function proseReminder(hits: readonly (Shown & { readonly source: 'text' | 'thinking' })[]): string {
  const part = hits.every((hit) => hit.source === 'thinking') ? 'reasoning' : 'reply'
  return 'Stream rules, which the user switched on, checks your output against the rule files the user keeps. Your last ' + part + ' matched ' + rulesWord(hits) + '. It was not interrupted. Follow ' + them(hits) + ' from now on.\n\n' + blocks(hits)
}
