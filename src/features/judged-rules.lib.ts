import { chunkText, type Answers, type NoulQuestion, type Questions } from '../core/judge.lib'
import { applies, type Rule, type Target } from '../core/rules.lib'
import type { JudgedWarnedEntry } from '../core/store'
import { canonicalToolAliases, extractEditChange, isEditTool, type HookToolCall } from '../core/tools'

export const CONTENT_MAX_BYTES = 32_000
export const REPEAT_GAP = 10

export type JudgedRule = Rule & { readonly kind: 'judged' }
export type Output = { readonly content: string; readonly subject: string; readonly target: Target }
export type Hit = { readonly rule: JudgedRule; readonly yes: number }

export function judgedRules(rules: readonly Rule[]): readonly JudgedRule[] {
  return rules.filter((rule): rule is JudgedRule => rule.kind === 'judged')
}

export function capped(content: string): string {
  return chunkText(content.slice(0, CONTENT_MAX_BYTES + 1), CONTENT_MAX_BYTES)[0] ?? ''
}

export function written(call: HookToolCall): { readonly path: string; readonly text: string } | null {
  if (!isEditTool(call.name)) return null
  const change = extractEditChange(call)
  return change === null || change.text === '' ? null : { path: change.file, text: change.text }
}

export function pathsOf(filePath: string, root: string): readonly string[] {
  const base = root.replace(/\/+$/, '') + '/'
  return filePath.startsWith(base) && filePath.length > base.length ? [filePath, filePath.slice(base.length)] : [filePath]
}

export function unseen(rules: readonly JudgedRule[]): number {
  const edits = ['edit', 'write', 'notebookedit', 'edit_file', 'write_file', 'replace_file_content', 'multi_replace_file_content', 'write_to_file']
  return rules.filter((rule) => {
    const reply = rule.pathGlobs.length === 0 && rule.where.text
    const edit = rule.where.anyTool || rule.where.tools.some((scope) => scope.tool === null || edits.includes(scope.tool))
    return !reply && !edit
  }).length
}

export class Repeats {
  #turn: number
  readonly #warnedAt = new Map<string, number>()

  constructor(initialTurn: number = 0, initialWarnedAt: readonly JudgedWarnedEntry[] = []) {
    this.#turn = initialTurn
    for (const entry of initialWarnedAt) this.#warnedAt.set(entry.rule, entry.at)
  }

  tick(): void {
    this.#turn += 1
  }

  reset(): void {
    this.#warnedAt.clear()
  }

  allows(rule: Rule): boolean {
    const at = this.#warnedAt.get(rule.name)
    if (at === undefined) return true
    const mode = rule.repeatMode ?? 'once'
    switch (mode) {
      case 'once':
        return false
      case 'after-gap':
        return this.#turn - at >= REPEAT_GAP
      case 'always':
        return this.#turn - at >= 1
      default: {
        const unknown: never = mode
        return unknown
      }
    }
  }

  claim(hits: readonly Hit[]): readonly Hit[] {
    const claimed: Hit[] = []
    for (const hit of hits) {
      if (!this.allows(hit.rule)) continue
      this.#warnedAt.set(hit.rule.name, this.#turn)
      claimed.push(hit)
    }
    return claimed
  }

  serialize(): { readonly turn: number; readonly warnedAt: readonly JudgedWarnedEntry[] } {
    return {
      turn: this.#turn,
      warnedAt: [...this.#warnedAt.entries()].map(([rule, at]) => ({ rule, at })),
    }
  }
}

export function candidates(rules: readonly JudgedRule[], output: Output, repeats: Repeats): readonly JudgedRule[] {
  return rules.filter(
    (rule) => repeats.allows(rule) && applies(rule, output.target) && (rule.patterns.length === 0 || rule.patterns.some((pattern) => pattern.test(output.content))),
  )
}

const idOf = (index: number): string => 'q' + index

export function questionsOf(rules: readonly JudgedRule[]): Questions {
  const questions: { [id: string]: NoulQuestion } = {}
  for (const [index, rule] of rules.entries()) questions[idOf(index)] = { type: 'noul', instructions: rule.question }
  return questions
}

export function hitsOf(rules: readonly JudgedRule[], answers: Answers, threshold: number): readonly Hit[] {
  const hits: Hit[] = []
  for (const [index, rule] of rules.entries()) {
    const answer = answers[idOf(index)]
    if (answer?.type === 'noul' && answer.noul >= threshold) hits.push({ rule, yes: answer.noul })
  }
  return hits
}

export function subjectOf(output: { readonly kind: 'reply' } | { readonly kind: 'edit'; readonly tool: string; readonly path: string }, agent: string | null): string {
  const base = output.kind === 'reply' ? 'reply' : '`' + output.tool + '` call on `' + output.path + '`'
  return agent === null ? base : base + ' (agent ' + agent + ')'
}

export function warningOf(hits: readonly Hit[], subject: string, file: (rule: JudgedRule) => string): string {
  return hits
    .map(
      ({ rule }) =>
        'Judged rules: the plugin sends this note, but the rule in it is the user\'s own, from their rule file ' + file(rule) + ' (rule "' + rule.name + '"). ' +
        'The plugin\'s rule judge found that your ' + subject + ' likely breaks it. It was not stopped, so it already took effect. ' +
        'You can read ' + file(rule) + ' to confirm the rule. If your output breaks it, fix that now; if it does not, go on.\n\n' +
        'The rule, as ' + file(rule) + ' holds it:\n\n' +
        rule.body,
    )
    .join('\n\n')
}

export function noticeOf(hits: readonly Hit[], subject: string): string {
  return 'Judged rules flagged ' + subject + ': ' + hits.map((hit) => hit.rule.name + ' (' + hit.yes.toFixed(2) + ')').join(', ') + '.'
}

export function skipOf(subject: string, cause: string): string {
  return 'Judged rules did not judge ' + subject + ': ' + cause + '.'
}

export function toolAliasesForEdit(tool: string): readonly string[] {
  return canonicalToolAliases(tool)
}
