import * as v from '../../vendor/valibot/index.mjs'
import type { Judge, JudgeBackend, ModpackConfig, Secret } from './config'
import { FEATURES, PLUGIN, VERSION, type FeatureId } from './features'
import { parseLoopbackHttpOrigin, type ClockHost, type HttpHost, type HttpResponse } from './host'
import {
  buildQuestions,
  combineVerdicts,
  deriveVerdict,
  renderScorecard,
  reviewParts,
  riskOf,
  type Answer,
  type Answers,
  type PartResult,
  type Question,
  type Questions,
  type ReviewParts,
  type Subject,
  type Verdict,
} from './judge.lib'
import { JUDGE_KEY_FIELDS, howToSet, readEnvKeys, type EnvKeys, type EnvSource } from './key-variable'
import type { Outbound } from './outbound'
import { oneLine, type Receipts } from './receipts'

export type JudgeHost = {
  readonly http: HttpHost
  readonly clock: Pick<ClockHost, 'now'>
  readonly env: EnvSource
}

export type AskResult =
  | { readonly kind: 'answered'; readonly answers: Answers; readonly model: string }
  | { readonly kind: 'unavailable'; readonly reason: string }

export type ReviewResult =
  | { readonly kind: 'scorecard'; readonly verdict: Verdict; readonly risk: number; readonly scorecard: string }
  | { readonly kind: 'skipped'; readonly reason: string }

export const DEADLINE_MS = 90_000
export const ATTEMPTS = 2
export const RETRIED: ReadonlySet<number> = new Set([500, 502, 503, 504])
export const MAX_IN_FLIGHT = 8
export const OPENROUTER_UNCHECKED = 'OpenRouter judge: not yet checked against the live service'

const PATHS: { readonly [B in JudgeBackend]: string } = { typesafe: '/v1/systemone', openrouter: '/api/alpha/decisions' }
const KEY_NAMES: { readonly [B in JudgeBackend]: string } = { typesafe: 'TypeSafe', openrouter: 'OpenRouter' }
const OPENROUTER_MODELS: ReadonlyMap<string, string> = new Map([['jev-1.14.0', 'typesafe/jev-1.14']])

const USER_AGENT = PLUGIN + '/' + VERSION
const TIMED_OUT = 'judge request timed out'
const MALFORMED = 'judge answer was malformed'
const REFUSED = 'judge refused to answer'

const Reply = v.object({
  answers: v.record(v.string(), v.unknown()),
  model: v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/)),
})
const Probability = v.pipe(v.number(), v.minValue(0), v.maxValue(1))
const NoulReply = v.object({ type: v.literal('noul'), noul: Probability })
const ScoreReply = v.object({ type: v.literal('score'), probabilities: v.record(v.string(), v.unknown()) })
const RefusalReply = v.object({ type: v.literal('refusal') })

export class JudgeClient {
  readonly settings: Judge
  readonly env: EnvKeys
  readonly outbound: Outbound
  readonly #fellBack: (note: string) => void
  readonly #onStop?: ((cause: string) => void) | undefined
  readonly #waiting: (() => void)[] = []
  #inFlight = 0
  #stopCause: string | null = null
  #isKeyNoted = false

  constructor(
    settings: Judge,
    env: EnvKeys,
    outbound: Outbound,
    fellBack: (note: string) => void,
    initialStopCause: string | null = null,
    onStop?: (cause: string) => void,
  ) {
    this.settings = settings
    this.env = env
    this.outbound = outbound
    this.#fellBack = fellBack
    this.#stopCause = initialStopCause
    this.#onStop = onStop
  }

  get key(): Secret | null {
    return this.env.judge.key ?? this.env.key(JUDGE_KEY_FIELDS[this.settings.backend]) ?? null
  }

  get stopCause(): string | null {
    return this.#stopCause
  }

  admit(): { readonly key: string } | { readonly cause: string } {
    if (this.#stopCause !== null) return { cause: this.#stopCause }
    const { key } = this
    if (key !== null) return { key: key.reveal() }
    const { name } = this.env.judge
    const how = howToSet(this.env, JUDGE_KEY_FIELDS[this.settings.backend])
    return { cause: `no usable ${KEY_NAMES[this.settings.backend]} key is set` + (name === null ? '' : `, and $${name} gave none`) + '; ' + how }
  }

  stop(cause: string): void {
    if (this.#stopCause !== null) return
    this.#stopCause = cause
    this.#fellBack('the judge stopped for this conversation: ' + cause)
    this.#onStop?.(cause)
  }

  noteKeyRead(): void {
    const { read } = this.env.judge
    if (this.#isKeyNoted || read?.kind !== 'failed') return
    this.#isKeyNoted = true
    this.#fellBack(read.reason + ', so the judge uses its backend variable')
  }

  async slot(): Promise<() => void> {
    if (this.#inFlight < MAX_IN_FLIGHT) this.#inFlight += 1
    else await new Promise<void>((resolve) => this.#waiting.push(resolve))
    let isFree = false
    return () => {
      if (isFree) return
      isFree = true
      const next = this.#waiting.shift()
      if (next === undefined) this.#inFlight -= 1
      else next()
    }
  }
}

export function loopbackJudgeOrigin(env: EnvSource): string | undefined {
  return parseLoopbackHttpOrigin(env.get('AGY_MODPACK_TEST_JUDGE'))
}

export function judgeFor(
  config: ModpackConfig,
  env: EnvKeys,
  outbound: Outbound,
  receipts: Receipts,
  initialStopCause: string | null = null,
  onStop?: (cause: string) => void,
  originOverride?: string,
): JudgeClient | null {
  const users = judgeUsers(config)
  const rawSettings = judgeSettings(config)
  if (rawSettings === null) return null
  const settings: Judge = originOverride === undefined ? rawSettings : { ...rawSettings, origin: originOverride }
  if (settings.backend === 'openrouter') for (const id of users) receipts.note(id, OPENROUTER_UNCHECKED)
  return new JudgeClient(
    settings,
    env,
    outbound,
    (note) => {
      for (const id of users) receipts.fellBack(id, note)
    },
    initialStopCause,
    onStop,
  )
}

function judgeUsers(config: ModpackConfig): readonly FeatureId[] {
  return FEATURES.flatMap(({ id }) => {
    const feature = config[id]
    return feature.enabled && 'judge' in feature ? [id] : []
  })
}

export function judgeSettings(config: ModpackConfig): Judge | null {
  for (const id of judgeUsers(config)) {
    const feature = config[id]
    if (feature.enabled && 'judge' in feature) return feature.judge
  }
  return null
}

export async function ask(
  $: JudgeHost,
  judge: JudgeClient,
  state: { readonly [key: string]: string },
  questions: Questions,
  deadlineMs: number = DEADLINE_MS,
): Promise<AskResult> {
  try {
    const deadline = (await $.clock.now()) + deadlineMs
    readEnvKeys($.env, judge.env)
    judge.noteKeyRead()
    const admitted = judge.admit()
    if ('cause' in admitted) return { kind: 'unavailable', reason: admitted.cause }
    let sentState: { readonly [key: string]: string }
    let sentQuestions: Questions
    try {
      sentState = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, judge.outbound.redact(value)]))
      sentQuestions = redactQuestions(judge.outbound, questions)
    } catch (error) {
      return { kind: 'unavailable', reason: maskFailed(error) }
    }
    const result = await call($, judge, sentState, sentQuestions, deadline)
    return 'cause' in result ? { kind: 'unavailable', reason: result.cause } : { kind: 'answered', answers: result.answers, model: result.model }
  } catch (error) {
    return { kind: 'unavailable', reason: 'the judge failed: ' + redactError(judge.outbound, error) }
  }
}

export async function review($: JudgeHost, judge: JudgeClient, subject: Subject, deadlineMs: number = DEADLINE_MS): Promise<ReviewResult> {
  try {
    const deadline = (await $.clock.now()) + deadlineMs
    readEnvKeys($.env, judge.env)
    judge.noteKeyRead()
    const admitted = judge.admit()
    if ('cause' in admitted) return { kind: 'skipped', reason: admitted.cause }
    let parts: ReviewParts
    let questions: Questions
    try {
      parts = reviewParts(redactSubject(judge.outbound, subject))
      const file = subject.route === 'write' ? subject.file : ''
      questions = redactQuestions(judge.outbound, buildQuestions(subject.route, file, parts.completenessJudged))
    } catch (error) {
      return { kind: 'skipped', reason: maskFailed(error) }
    }
    const results = await Promise.all(parts.states.map((state) => call($, judge, state, questions, deadline)))
    const verdict = combineVerdicts(results.map((result) => ('cause' in result ? null : deriveVerdict(subject.route, result.answers))))
    if (verdict === null) {
      const failed = results.find((result) => 'cause' in result)
      return { kind: 'skipped', reason: failed !== undefined && 'cause' in failed ? failed.cause : 'the judge gave no verdict' }
    }
    return { kind: 'scorecard', verdict, risk: riskOf(subject.route, results), scorecard: renderScorecard(subject.route, results, parts.completenessJudged) }
  } catch (error) {
    return { kind: 'skipped', reason: 'the judge failed: ' + redactError(judge.outbound, error) }
  }
}

function redactError(outbound: Outbound, error: unknown): string {
  const raw = oneLine(error)
  try {
    return outbound.redact(raw)
  } catch {
    return raw
  }
}

function maskFailed(error: unknown): string {
  return 'the text could not be masked: ' + oneLine(error)
}

function redactSubject(outbound: Outbound, subject: Subject): Subject {
  const redact = (text: string): string => outbound.redact(text)
  switch (subject.route) {
    case 'write':
      return {
        route: 'write',
        file: redact(subject.file),
        text: redact(subject.text),
        ...(subject.request === undefined ? {} : { request: redact(subject.request) }),
      }
    case 'plan':
      return { route: 'plan', text: redact(subject.text) }
    case 'stop':
      return { route: 'stop', text: redact(subject.text) }
    default: {
      const unknown: never = subject
      return unknown
    }
  }
}

function redactQuestions(outbound: Outbound, questions: Questions): Questions {
  const redact = (text: string): string => outbound.redact(text)
  const sent: { [id: string]: Question } = {}
  for (const [id, question] of Object.entries(questions)) {
    switch (question.type) {
      case 'noul': {
        const { criteria } = question
        sent[id] = {
          type: 'noul',
          instructions: redact(question.instructions),
          ...(criteria === undefined ? {} : { criteria: { true: redact(criteria.true), false: redact(criteria.false) } }),
        }
        break
      }
      case 'score': {
        const [lowest, next, ...higher] = question.criteria
        sent[id] = { type: 'score', instructions: redact(question.instructions), criteria: [redact(lowest), redact(next), ...higher.map(redact)] }
        break
      }
      default: {
        const unknown: never = question
        return unknown
      }
    }
  }
  return sent
}

async function call(
  $: JudgeHost,
  judge: JudgeClient,
  state: { readonly [key: string]: string },
  questions: Questions,
  deadline: number,
): Promise<PartResult> {
  const free = await judge.slot()
  try {
    let failure: PartResult = { cause: TIMED_OUT }
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const admitted = judge.admit()
      if ('cause' in admitted) return { cause: admitted.cause }
      const left = deadline - (await $.clock.now())
      if (left <= 0) return { cause: TIMED_OUT }
      const { backend, origin, model } = judge.settings
      let response: HttpResponse
      try {
        response = await $.http.fetch(origin + PATHS[backend], {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + admitted.key, 'Content-Type': 'application/json', Accept: 'application/json', 'user-agent': USER_AGENT },
          body: JSON.stringify({ model: backend === 'openrouter' ? (OPENROUTER_MODELS.get(model) ?? model) : model, state, questions }),
          redirect: 'manual',
          timeoutMs: Math.ceil(left),
        })
      } catch (error) {
        if ((await $.clock.now()) >= deadline) return { cause: TIMED_OUT }
        failure = { cause: 'judge request failed: ' + redactError(judge.outbound, error) }
        continue
      }
      const failed = `judge request failed: HTTP ${response.status}`
      if (response.status === 401 || response.status === 403) {
        judge.stop(failed)
        return { cause: failed }
      }
      if (response.ok) return readReply(response.text, questions)
      if (!RETRIED.has(response.status)) return { cause: failed }
      failure = { cause: failed }
    }
    return failure
  } finally {
    free()
  }
}

function readReply(text: string, questions: Questions): PartResult {
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return { cause: MALFORMED }
  }
  const reply = v.safeParse(Reply, payload)
  if (!reply.success) return { cause: MALFORMED }
  const answers: { [id: string]: Answer } = {}
  for (const [id, question] of Object.entries(questions)) {
    const raw: unknown = Object.hasOwn(reply.output.answers, id) ? reply.output.answers[id] : undefined
    if (raw === undefined) return { cause: MALFORMED }
    if (v.is(RefusalReply, raw)) return { cause: REFUSED }
    const answer = readAnswer(question, raw)
    if (answer === null) return { cause: MALFORMED }
    answers[id] = answer
  }
  return { answers, model: reply.output.model }
}

function readAnswer(question: Question, raw: unknown): Answer | null {
  switch (question.type) {
    case 'noul': {
      const parsed = v.safeParse(NoulReply, raw)
      return parsed.success ? { type: 'noul', noul: parsed.output.noul } : null
    }
    case 'score': {
      const parsed = v.safeParse(ScoreReply, raw)
      if (!parsed.success) return null
      const probabilities: { [level: string]: number } = {}
      for (let level = 0; level < question.criteria.length; level += 1) {
        const key = String(level)
        const value = v.safeParse(Probability, Object.hasOwn(parsed.output.probabilities, key) ? parsed.output.probabilities[key] : undefined)
        if (!value.success) return null
        probabilities[key] = value.output
      }
      return { type: 'score', probabilities }
    }
    default: {
      const unknown: never = question
      return unknown
    }
  }
}
