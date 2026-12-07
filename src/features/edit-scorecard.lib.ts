import { PLUGIN } from '../core/features'
import type { ReviewResult } from '../core/judge'
import { FAIL_AT, notice, PASS_BELOW, scoreText, VERDICT_WORDS, type Verdict } from '../core/judge.lib'
import type { EditTurnFile } from '../core/store'
import type { EditChange } from '../core/tools'

export const HOLD_MS = 8_000
export const MAX_OVERRIDES = 64

export function callKey(tool: string, args: Readonly<Record<string, unknown>>): string {
  const sorted = Object.keys(args)
    .sort()
    .map((key) => [key, args[key]])
  return JSON.stringify([tool, sorted])
}

export class Overrides {
  readonly #keys: Set<string>

  constructor(initial: readonly string[] = []) {
    this.#keys = new Set(initial.slice(-MAX_OVERRIDES))
  }

  add(key: string): void {
    this.#keys.delete(key)
    this.#keys.add(key)
    const oldest = this.#keys.values().next()
    if (this.#keys.size > MAX_OVERRIDES && oldest.done !== true) this.#keys.delete(oldest.value)
  }

  take(key: string): boolean {
    return this.#keys.delete(key)
  }

  values(): readonly string[] {
    return [...this.#keys]
  }
}

export type TurnFile = { readonly file: string; readonly text: string; readonly edits: number }

export class TurnChanges {
  readonly #files = new Map<string, { texts: string[]; edits: number }>()

  constructor(initial: readonly EditTurnFile[] = []) {
    for (const item of initial) {
      this.#files.set(item.file, { texts: [...item.texts], edits: item.edits })
    }
  }

  add(change: EditChange): void {
    const kept = this.#files.get(change.file)
    if (kept === undefined) {
      this.#files.set(change.file, { texts: [change.text], edits: 1 })
      return
    }
    if (change.isWhole) kept.texts = []
    kept.texts.push(change.text)
    kept.edits += 1
  }

  takeAll(): readonly TurnFile[] {
    const out = [...this.#files.entries()].map(([file, kept]) => ({
      file,
      text: kept.texts.join('\n'),
      edits: kept.edits,
    }))
    this.#files.clear()
    return out
  }

  serialize(): readonly EditTurnFile[] {
    return [...this.#files.entries()].map(([file, kept]) => ({
      file,
      texts: [...kept.texts],
      edits: kept.edits,
    }))
  }
}

export const MARKS: { readonly [V in Verdict]: string } = {
  FAIL: '\u{2717} ' + VERDICT_WORDS.FAIL,
  UNCERTAIN: '! ' + VERDICT_WORDS.UNCERTAIN,
  PASS: '\u{2713} ' + VERDICT_WORDS.PASS,
}

const SOURCE = `From the ${PLUGIN} judge, not the user.`
const SCALE = `@ is the highest P(defect): ${VERDICT_WORDS.FAIL} from ${FAIL_AT.toFixed(2)}, ${VERDICT_WORDS.PASS} below ${PASS_BELOW.toFixed(2)}.`

export const ADVICE: { readonly [V in Exclude<Verdict, 'PASS'> | 'REFUSED']: string } = {
  REFUSED: `${SOURCE} ${SCALE} The edit was refused and not made. Fix each material defect above and edit again; if the judge is wrong, repeat the same edit unchanged and say in one line why.`,
  FAIL: `${SOURCE} ${SCALE} Fix each material defect above before going on, or say in one line why the judge is wrong.`,
  UNCERTAIN: `${SOURCE} ${SCALE} Advisory: check each concern above, fix the real ones, and go on.`,
}

export type Scored = Omit<Extract<ReviewResult, { readonly kind: 'scorecard' }>, 'kind'>
export type When = { readonly kind: 'in-time' } | { readonly kind: 'refused' } | { readonly kind: 'late' } | { readonly kind: 'turn-end'; readonly edits: number }
export type Label = { readonly feature: 'Edit scorecard' | 'Plan scorecard'; readonly target: string; readonly when: When }

function whenText(of: When): string | null {
  switch (of.kind) {
    case 'in-time':
      return null
    case 'refused':
      return '(edit refused)'
    case 'late':
      return '(arrived late)'
    case 'turn-end':
      return `(turn end, ${of.edits} ${of.edits === 1 ? 'edit' : 'edits'})`
    default: {
      const unknown: never = of
      return unknown
    }
  }
}

function head(label: Label, mark: string | null): string {
  const parts = [label.feature, mark, label.target === '' ? null : `[${label.target}]`, whenText(label.when)]
  return parts.filter((part) => part !== null).join(' ')
}

export function card(label: Label, { verdict, risk, scorecard }: Scored): string {
  const shown = `${head(label, MARKS[verdict] + ' ' + scoreText(risk))}:\n${scorecard}`
  if (verdict === 'PASS') return shown
  return shown + '\n' + ADVICE[label.when.kind === 'refused' ? 'REFUSED' : verdict]
}

export function skipLine(label: Label, reason: string): string {
  return `${head(label, null)}: ${notice(reason)}`
}

export function isAdvice(verdict: Verdict): boolean {
  return verdict !== 'PASS'
}
