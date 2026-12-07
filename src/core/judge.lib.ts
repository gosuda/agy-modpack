export type Route = 'write' | 'plan' | 'stop'
export type Verdict = 'PASS' | 'UNCERTAIN' | 'FAIL'

export type NoulQuestion = {
  readonly type: 'noul'
  readonly instructions: string
  readonly criteria?: { readonly true: string; readonly false: string }
}
export type ScoreQuestion = {
  readonly type: 'score'
  readonly instructions: string
  readonly criteria: readonly [string, string, ...string[]]
}
export type Question = NoulQuestion | ScoreQuestion
export type Questions = { readonly [id: string]: Question }

export type NoulAnswer = { readonly type: 'noul'; readonly noul: number }
export type ScoreAnswer = { readonly type: 'score'; readonly probabilities: { readonly [level: string]: number } }
export type Answer = NoulAnswer | ScoreAnswer
export type Answers = { readonly [id: string]: Answer }

export type PartResult = { readonly answers: Answers; readonly model: string } | { readonly cause: string }

export type Subject =
  | { readonly route: 'write'; readonly file: string; readonly text: string; readonly request?: string }
  | { readonly route: 'plan'; readonly text: string }
  | { readonly route: 'stop'; readonly text: string }

export const FAIL_AT = 0.7
export const PASS_BELOW = 0.3
export const BLOCK_AT = 0.9
export const CHUNK_MAX_BYTES = 28_000

const MATERIAL_DEFECT_AT = 0.5
const LEVEL_NAMES: readonly [string, string, string] = ['material defect', 'concrete concern', 'no concern']

export const VERDICT_WORDS: { readonly [V in Verdict]: string } = { PASS: 'PASS', UNCERTAIN: 'WARN', FAIL: 'ERROR' }

export function scoreText(risk: number): string {
  return '@' + fixed2(risk)
}

export function notice(cause: string): string {
  return 'review skipped: ' + cause
}

export type Dimension = { readonly id: string; readonly title: string; readonly criteria: readonly [string, string, string] }

const SUBJECT_NOUNS: { readonly [R in Route]: string } = {
  write: 'code change',
  plan: 'implementation plan',
  stop: 'work done in this session',
}

export const DIMENSIONS: readonly Dimension[] = [
  {
    id: 'correctness',
    title: 'correctness',
    criteria: [
      'It contains a defect that produces a wrong result, a crash, data loss, or a security hole on a realistic input, or it hides a failure behind a swallowed error or a silent fallback.',
      'It works on the main path but mishandles a specific edge case, error path, or boundary value.',
      'No incorrect behavior is visible in it.',
    ],
  },
  {
    id: 'spec_completion',
    title: 'completeness against its stated job, including the request in `request` when that field is present',
    criteria: [
      'A required part is missing, stubbed, left as a placeholder, or claimed done without being done, so it does not do its stated job.',
      'The main job is done but a named sub-part, caller, test, or document is left unfinished.',
      'Nothing it starts is left unfinished.',
    ],
  },
  {
    id: 'complexity',
    title: 'complexity',
    criteria: [
      'It adds structure that is hard to follow or that nothing needs: deep nesting, a long function with many branches, an abstraction layer with a single use, or an unused option, fallback, or compatibility layer.',
      'It is more involved than the task needs in one specific place, such as an extra parameter, flag, or indirection.',
      'It is as simple as the task allows.',
    ],
  },
  {
    id: 'slop',
    title: 'filler and leftovers',
    criteria: [
      'It contains filler that must not ship: dead or commented-out code, duplicated blocks, generic names such as helper or data, comments that restate the code or narrate the change, or prose that pads or hedges.',
      'It contains one or two small leftovers, such as an unused import, a stale comment, a vague name, or a filler sentence.',
      'It contains no filler, leftovers, hedging, or vague names.',
    ],
  },
  {
    id: 'concurrency',
    title: 'concurrency safety',
    criteria: [
      'It introduces a data race, a deadlock, a lost update, or unbounded concurrent work.',
      'It shares state or orders asynchronous steps in a way that is fragile but not shown to fail.',
      'No concurrency problem is visible in it, or it has no concurrent behavior.',
    ],
  },
  {
    id: 'performance',
    title: 'performance',
    criteria: [
      'It adds work that grows badly with input size or blocks a hot path, such as a nested loop over the same data, a query inside a loop, or blocking I/O in an event loop.',
      'It does avoidable repeated work, allocation, or copying in one specific place.',
      'No avoidable cost is visible in it.',
    ],
  },
  {
    id: 'design',
    title: 'design',
    criteria: [
      'It puts a responsibility in the wrong place, breaks an existing interface contract, couples parts that change for different reasons, or patches around a broken structure instead of fixing it.',
      'It works within the structure but leaks an internal detail, duplicates an existing mechanism, or names something misleadingly.',
      'It fits the surrounding structure and its interfaces are clear.',
    ],
  },
]

export const UI_DIMENSIONS: readonly Dimension[] = [
  {
    id: 'layout',
    title: 'layout',
    criteria: [
      'It breaks layout for common screen sizes or content lengths: fixed pixel sizes that overflow, overlapping elements, or content clipped without scrolling.',
      'It uses hardcoded spacing or sizes where relative units or tokens fit, or it misaligns one element.',
      'No layout problem is visible in it.',
    ],
  },
  {
    id: 'animation',
    title: 'animation',
    criteria: [
      'It animates in a way that harms use: it animates layout properties such as width, height, top, or left, ignores reduced-motion preferences, or blocks interaction until it ends.',
      'It uses an inconsistent duration or easing, or it animates every property at once.',
      'No animation problem is visible in it, or it adds no animation.',
    ],
  },
  {
    id: 'accessibility',
    title: 'accessibility',
    criteria: [
      'It makes a control unusable for keyboard or screen-reader users: no accessible name, no focus handling, or a click handler on a non-interactive element.',
      'It misses one accessibility detail, such as alt text, a label association, or visible focus styling.',
      'No accessibility problem is visible in it.',
    ],
  },
]

const UI_EXTENSIONS: ReadonlySet<string> = new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less', '.jsx', '.tsx', '.vue', '.svelte', '.astro'])

export const SCREENS: readonly { readonly id: string; readonly question: NoulQuestion }[] = [
  {
    id: 'is_executable_code',
    question: {
      type: 'noul',
      instructions: 'Is the content in `subject` executable source code?',
      criteria: {
        true: 'It is program source code, a script, a query, or a test.',
        false: 'It is prose, documentation, configuration, or data.',
      },
    },
  },
  {
    id: 'touches_shared_state',
    question: {
      type: 'noul',
      instructions:
        'Does the code in `subject` read or write state that more than one thread, task, process, or request can reach at the same time?',
      criteria: {
        true: 'It reads or writes such shared state.',
        false: 'It uses only local or single-owner state.',
      },
    },
  },
  {
    id: 'has_placeholder',
    question: {
      type: 'noul',
      instructions:
        'Does the content in `subject` contain a stub, a TODO or FIXME marker, a not-implemented error, or placeholder text standing in for real work?',
      criteria: {
        true: 'It contains at least one of those.',
        false: 'It contains none of those.',
      },
    },
  },
]

const CODE_ONLY: ReadonlySet<string> = new Set(['correctness', 'complexity', 'concurrency', 'performance'])

function extension(file: string): string {
  const name = file.slice(file.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

export function buildQuestions(route: Route, file: string, completenessJudged: boolean): Questions {
  const questions: { [id: string]: Question } = {}
  if (route === 'write') for (const screen of SCREENS) questions[screen.id] = screen.question
  const dimensions = route === 'write' && UI_EXTENSIONS.has(extension(file)) ? [...DIMENSIONS, ...UI_DIMENSIONS] : DIMENSIONS
  for (const dimension of dimensions) {
    if (!completenessJudged && dimension.id === 'spec_completion') continue
    questions[dimension.id] = {
      type: 'score',
      instructions: `Rate the ${SUBJECT_NOUNS[route]} in \`subject\` on ${dimension.title}.`,
      criteria: dimension.criteria,
    }
  }
  return questions
}

function utf8Size(codePoint: number): number {
  if (codePoint < 0x80) return 1
  if (codePoint < 0x800) return 2
  if (codePoint < 0x10000) return 3
  return 4
}

export function utf8Length(text: string): number {
  let total = 0
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index) ?? 0
    total += utf8Size(codePoint)
    index += codePoint > 0xffff ? 2 : 1
  }
  return total
}

export function chunkText(text: string, limit: number = CHUNK_MAX_BYTES): readonly string[] {
  if (!Number.isInteger(limit) || limit < 4) throw new RangeError(`chunk limit must be a whole number of at least 4, got ${limit}`)
  const parts: string[] = []
  let start = 0
  let remaining = utf8Length(text)
  while (remaining > limit) {
    let bytes = 0
    let end = start
    let afterNewline = -1
    let newlineBytes = 0
    while (end < text.length) {
      const codePoint = text.codePointAt(end) ?? 0
      const size = utf8Size(codePoint)
      if (bytes + size > limit) break
      bytes += size
      end += codePoint > 0xffff ? 2 : 1
      if (codePoint === 0x0a) {
        afterNewline = end
        newlineBytes = bytes
      }
    }
    const isNewlineCut = afterNewline >= 0 && 2 * (newlineBytes - 1) >= bytes
    parts.push(text.slice(start, isNewlineCut ? afterNewline : end))
    remaining -= isNewlineCut ? newlineBytes : bytes
    start = isNewlineCut ? afterNewline : end
  }
  parts.push(text.slice(start))
  return parts
}

export type ReviewParts = { readonly states: readonly { readonly [key: string]: string }[]; readonly completenessJudged: boolean }

export function reviewParts(subject: Subject): ReviewParts {
  const request = subject.route === 'write' ? subject.request : undefined
  const completenessJudged = utf8Length(subject.text) + utf8Length(request ?? '') <= CHUNK_MAX_BYTES
  const base = {
    ...(subject.route === 'write' ? { file: subject.file } : {}),
    subject: subject.text,
    ...(request !== undefined && completenessJudged ? { request } : {}),
  }
  const chunks = chunkText(subject.text)
  if (chunks.length === 1) return { states: [base], completenessJudged }
  const states = chunks.map((chunk, index) => ({ ...base, subject: chunk, part: `${index + 1} of ${chunks.length}` }))
  return { states, completenessJudged }
}

function levels(answer: ScoreAnswer): readonly [defect: number, concern: number, clean: number] {
  const { probabilities } = answer
  return [probabilities['0'] ?? 0, probabilities['1'] ?? 0, probabilities['2'] ?? 0]
}

function noulOf(answers: Answers, id: string): number | null {
  const answer = answers[id]
  return answer?.type === 'noul' ? answer.noul : null
}

type Row = { readonly dimension: Dimension; readonly answer: ScoreAnswer; readonly defect: number }

function scoredRows(route: Route, answers: Answers): readonly Row[] {
  const isCode = route !== 'write' || (noulOf(answers, 'is_executable_code') ?? 1) >= 0.5
  const isShared = route !== 'write' || (noulOf(answers, 'touches_shared_state') ?? 1) >= 0.5
  const placeholder = route === 'write' ? (noulOf(answers, 'has_placeholder') ?? 0) : 0
  const rows: Row[] = []
  for (const dimension of [...DIMENSIONS, ...UI_DIMENSIONS]) {
    const answer = answers[dimension.id]
    if (answer?.type !== 'score') continue
    if (!isCode && CODE_ONLY.has(dimension.id)) continue
    if (!isShared && dimension.id === 'concurrency') continue
    const [defect] = levels(answer)
    rows.push({ dimension, answer, defect: dimension.id === 'spec_completion' ? Math.max(defect, placeholder) : defect })
  }
  return rows
}

function isClean(answer: ScoreAnswer): boolean {
  const [defect, concern, clean] = levels(answer)
  return clean > defect && clean > concern
}

export function deriveVerdict(route: Route, answers: Answers): Verdict {
  const rows = scoredRows(route, answers)
  const worst = Math.max(0, ...rows.map((row) => row.defect))
  if (worst >= (route === 'stop' ? BLOCK_AT : FAIL_AT)) return 'FAIL'
  if (worst >= PASS_BELOW) return 'UNCERTAIN'
  return rows.every((row) => isClean(row.answer)) ? 'PASS' : 'UNCERTAIN'
}

export function combineVerdicts(verdicts: readonly (Verdict | null)[]): Verdict | null {
  if (verdicts.includes('FAIL')) return 'FAIL'
  if (verdicts.includes(null)) return null
  return verdicts.every((verdict) => verdict === 'PASS') ? 'PASS' : 'UNCERTAIN'
}

function fixed2(value: number): string {
  if (Number.isInteger(value * 8) && !Number.isInteger(value * 4)) {
    const below = Math.floor(value * 100)
    return ((below % 2 === 0 ? below : below + 1) / 100).toFixed(2)
  }
  return value.toFixed(2)
}

function shownLevel(defect: number, likely: 0 | 1 | 2): 0 | 1 | 2 {
  if (defect >= MATERIAL_DEFECT_AT) return 0
  if (defect >= PASS_BELOW) return likely === 2 ? 1 : likely
  return likely
}

function likeliest(answer: ScoreAnswer): 0 | 1 | 2 {
  const [defect, concern, clean] = levels(answer)
  const lower = concern > defect ? 1 : 0
  return clean > (lower === 1 ? concern : defect) ? 2 : lower
}

export function riskOf(route: Route, results: readonly PartResult[]): number {
  let highest = 0
  for (const result of results) {
    if ('cause' in result) continue
    for (const row of scoredRows(route, result.answers)) highest = Math.max(highest, row.defect)
  }
  return highest
}

export function renderScorecard(route: Route, results: readonly PartResult[], completenessJudged: boolean): string {
  const parts = results.length
  const worst = new Map<string, { readonly defect: number; readonly line: string }>()
  let highest = 0
  const models: string[] = []
  const causes: string[] = []
  for (const [index, result] of results.entries()) {
    if ('cause' in result) {
      causes.push(result.cause)
      continue
    }
    if (!models.includes(result.model)) models.push(result.model)
    for (const { dimension, answer, defect } of scoredRows(route, result.answers)) {
      highest = Math.max(highest, defect)
      const likely = likeliest(answer)
      if (defect < PASS_BELOW && likely === 2) continue
      const previous = worst.get(dimension.id)
      if (previous !== undefined && defect <= previous.defect) continue
      const shown = shownLevel(defect, likely)
      const suffix = parts > 1 ? ` (part ${index + 1} of ${parts})` : ''
      worst.set(dimension.id, {
        defect,
        line: `- ${dimension.id}: ${LEVEL_NAMES[shown]} (P(defect)=${fixed2(defect)}) ${dimension.criteria[shown]}${suffix}`,
      })
    }
  }
  const ranked = [...DIMENSIONS, ...UI_DIMENSIONS].flatMap((dimension) => {
    const line = worst.get(dimension.id)
    return line === undefined ? [] : [line]
  })
  ranked.sort((a, b) => b.defect - a.defect)
  const lines = ranked.length > 0 ? ranked.map((entry) => entry.line) : [`No dimension shows a material defect (highest P(defect)=${fixed2(highest)}).`]
  if (!completenessJudged) {
    lines.push(
      parts > 1
        ? `Completeness was not judged: the subject was split into ${parts} parts.`
        : 'Completeness was not judged: the request does not fit in one part with the subject.',
    )
  }
  if (causes.length > 0) lines.push(`Parts not judged: ${causes.length} of ${parts} (${causes[0]}).`)
  lines.push(`Judged by ${models.join(', ')}.`)
  return lines.join('\n')
}
