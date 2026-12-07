import { afterEach, describe, expect, test } from 'bun:test'
import { parse } from '../src/core/config'
import { nodeHttp, type HttpInit, type HttpResponse } from '../src/core/host'
import { ask, DEADLINE_MS, judgeFor, loopbackJudgeOrigin, OPENROUTER_UNCHECKED, review, type JudgeHost } from '../src/core/judge'
import {
  buildQuestions,
  CHUNK_MAX_BYTES,
  chunkText,
  combineVerdicts,
  deriveVerdict,
  renderScorecard,
  reviewParts,
  riskOf,
  utf8Length,
  type Answers,
  type PartResult,
} from '../src/core/judge.lib'
import { EnvKeys, readEnvKeys, type EnvSource } from '../src/core/key-variable'
import { FORMATS, Outbound } from '../src/core/outbound'
import { Receipts } from '../src/core/receipts'
import { CATALOG, loopbackRouteOverrides, Router, routerFor, type Fetch } from '../src/core/routes'

const servers: Bun.Server[] = []

function envFrom(record: Readonly<Record<string, string | undefined>>): EnvSource {
  return { get: (name: string) => record[name] }
}

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()?.stop(true)
  }
})

describe('Outbound.redact()', () => {
  test('redacts env-approved keys longest-first even as substrings', () => {
    const env = new EnvKeys(['typesafe_key', 'openrouter_key'], 'MY_JUDGE_VAR')
    readEnvKeys(
      envFrom({
        TYPESAFE_API_KEY: 'tok-abc',
        OPENROUTER_API_KEY: 'tok-abc-longer-12345',
        MY_JUDGE_VAR: 'custom-secret-val',
      }),
      env,
    )
    const outbound = new Outbound({ deepseek_key: 'inline-ds-key' }, env)
    const input = 'prefix tok-abc-longer-12345 middle tok-abc custom custom-secret-val ds inline-ds-key'
    const out = outbound.redact(input)

    expect(out).not.toContain('tok-abc-longer-12345')
    expect(out).not.toContain('tok-abc')
    expect(out).not.toContain('custom-secret-val')
    expect(out).not.toContain('inline-ds-key')
    expect(out).toContain('⟦SECRET:OPENROUTER_API_KEY:REDACTED⟧')
    expect(out).toContain('⟦SECRET:TYPESAFE_API_KEY:REDACTED⟧')
    expect(out).toContain('⟦SECRET:JUDGE_KEY_VARIABLE:REDACTED⟧')
    expect(out).toContain('⟦SECRET:DEEPSEEK_KEY:REDACTED⟧')
  })

  test('redacts all 6 known token formats and handles repeated/nested matches without looping', () => {
    expect(FORMATS).toHaveLength(6)
    const outbound = new Outbound({})

    const priv = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALe\n-----END RSA PRIVATE KEY-----'
    const escapedPriv = '-----BEGIN PRIVATE KEY-----\\nABC123\\n-----END PRIVATE KEY-----'
    const bearer = 'Authorization: BEARER%20eyJhbGciOiJIUzI1NiJ9.payload.sig=='
    const anth = 'token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz12345'
    const api = 'key="sk-proj-abcdefghijklmnopqrstuvwxyz12345"'
    const gh = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz and github_pat_1234567890abcdefghijklm'
    const aws = 'aws=AKIAIOSFODNN7EXAMPLE and ASIAIOSFODNN7EXAMPLE'

    const text = [priv, escapedPriv, bearer, anth, api, gh, aws].join(' | ')
    const redacted = outbound.redact(text)

    expect(redacted).not.toContain('MIIBOgIBAAJBALe')
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(redacted).not.toContain('sk-ant-api03')
    expect(redacted).not.toContain('sk-proj-')
    expect(redacted).not.toContain('ghp_1234567890')
    expect(redacted).not.toContain('github_pat_')
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(redacted).not.toContain('ASIAIOSFODNN7EXAMPLE')

    expect(redacted).toContain('⟦SECRET:PRIVATE_KEY:REDACTED⟧')
    expect(redacted).toContain('⟦SECRET:BEARER_TOKEN:REDACTED⟧')
    expect(redacted).toContain('⟦SECRET:ANTHROPIC_KEY:REDACTED⟧')
    expect(redacted).toContain('⟦SECRET:API_KEY:REDACTED⟧')
    expect(redacted).toContain('⟦SECRET:GITHUB_TOKEN:REDACTED⟧')
    expect(redacted).toContain('⟦SECRET:AWS_ACCESS_KEY:REDACTED⟧')

    // Idempotent on already-redacted output
    expect(outbound.redact(redacted)).toBe(redacted)
  })
})

describe('Router.complete() & routes.ts', () => {
  test('sends compliant Messages request, redacts prompt/system/error, and parses response', async () => {
    const captured: { url: string; method: string; headers: Record<string, string>; body: string }[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        const headers: Record<string, string> = {}
        req.headers.forEach((v, k) => {
          headers[k] = v
        })
        const body = await req.text()
        captured.push({ url: req.url, method: req.method, headers, body })
        return new Response(
          JSON.stringify({
            model: 'openai/gpt-5.6-terra',
            content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }],
            usage: { input_tokens: 11, output_tokens: 7 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    servers.push(server)

    const env = new EnvKeys(['openrouter_key'], null)
    readEnvKeys(envFrom({ OPENROUTER_API_KEY: 'sk-or-secret-key-9999999999' }), env)
    const outbound = new Outbound({}, env)
    const parsed = parse({ ask_model: true, routes_openrouter_model: '' })
    const router = routerFor(parsed.config, outbound, env, { openrouter: `http://127.0.0.1:${server.port}` })
    expect(router).not.toBeNull()
    if (router === null) return

    const res = await router.complete((url, init) => nodeHttp.fetch(url, init), 'openrouter', {
      prompt: 'Check key sk-or-secret-key-9999999999 and ghp_1234567890abcdefghijklmnopqrstuvwxyz',
      system: 'System AKIAIOSFODNN7EXAMPLE',
      maxTokens: 999_999,
      timeoutMs: 999_999,
    })

    expect(res).toEqual({
      kind: 'completed',
      text: 'hello world',
      model: 'openai/gpt-5.6-terra',
      usage: { inputTokens: 11, outputTokens: 7 },
    })

    expect(captured).toHaveLength(1)
    const req = captured[0]
    expect(req).toBeDefined()
    if (req !== undefined) {
      expect(req.method).toBe('POST')
      expect(req.url).toBe(`http://127.0.0.1:${server.port}/v1/messages`)
      expect(req.headers['authorization']).toBe('Bearer sk-or-secret-key-9999999999')
      expect(req.headers['user-agent']).toBe('agy-modpack/0.1.0')
      expect(req.headers['anthropic-version']).toBe('2023-06-01')
      expect(req.body).not.toContain('sk-or-secret-key-9999999999')
      expect(req.body).not.toContain('ghp_1234567890')
      expect(req.body).not.toContain('AKIAIOSFODNN7EXAMPLE')
      expect(req.body).toContain('⟦SECRET:OPENROUTER_API_KEY:REDACTED⟧')
      expect(req.body).toContain('⟦SECRET:GITHUB_TOKEN:REDACTED⟧')
      expect(req.body).toContain('⟦SECRET:AWS_ACCESS_KEY:REDACTED⟧')
      const json = JSON.parse(req.body) as { max_tokens: number }
      expect(json.max_tokens).toBe(CATALOG.openrouter.models[0].maxOutput)
    }
  })

  test('rejects missing key, redirects, 4xx/5xx with redacted error, empty content, malformed body, and network errors', async () => {
    const env = new EnvKeys(['openrouter_key'], null)
    readEnvKeys(envFrom({ OPENROUTER_API_KEY: 'sk-or-secret-key-9999999999' }), env)
    const outbound = new Outbound({}, env)
    const routes = parse({ ask_model: true }).config.ask_model
    if (!routes.enabled) return
    const router = new Router(routes.routes, outbound, env)

    const missing = await router.complete(async () => ({ status: 200, ok: true, headers: {}, text: '' }), 'deepseek', { prompt: 'hi' })
    expect(missing.kind).toBe('failed')
    if (missing.kind === 'failed') expect(missing.reason).toContain('no DeepSeek key is set')

    const redirectFetch: Fetch = async (_u, init: HttpInit): Promise<HttpResponse> => {
      expect(init.redirect).toBe('manual')
      return { status: 302, ok: false, headers: { location: 'https://evil' }, text: '' }
    }
    const redir = await router.complete(redirectFetch, 'openrouter', { prompt: 'hi' })
    expect(redir).toEqual({ kind: 'failed', reason: 'OpenRouter answered 302: a redirect, not followed' })

    const errJson = await router.complete(
      async () => ({
        status: 400,
        ok: false,
        headers: {},
        text: JSON.stringify({ error: { message: 'bad key sk-or-secret-key-9999999999' } }),
      }),
      'openrouter',
      { prompt: 'hi' },
    )
    expect(errJson.kind).toBe('failed')
    if (errJson.kind === 'failed') {
      expect(errJson.reason).not.toContain('sk-or-secret-key-9999999999')
      expect(errJson.reason).toContain('⟦SECRET:OPENROUTER_API_KEY:REDACTED⟧')
    }

    const emptyText = await router.complete(
      async () => ({
        status: 200,
        ok: true,
        headers: {},
        text: JSON.stringify({ model: 'm', content: [], usage: { input_tokens: 1, output_tokens: 0 }, stop_reason: 'end_turn' }),
      }),
      'openrouter',
      { prompt: 'hi' },
    )
    expect(emptyText).toEqual({ kind: 'failed', reason: 'OpenRouter answered with no text (stop reason: end_turn)' })

    const malformed = await router.complete(async () => ({ status: 200, ok: true, headers: {}, text: 'not json' }), 'openrouter', {
      prompt: 'hi',
    })
    expect(malformed.kind).toBe('failed')

    const threw = await router.complete(
      async () => {
        throw new Error('connect failed with sk-or-secret-key-9999999999')
      },
      'openrouter',
      { prompt: 'hi' },
    )
    expect(threw.kind).toBe('failed')
    if (threw.kind === 'failed') {
      expect(threw.reason).not.toContain('sk-or-secret-key-9999999999')
      expect(threw.reason).toContain('could not reach OpenRouter')
    }
  })

  test('loopbackRouteOverrides filters non-loopback and malformed entries', () => {
    const overrides = loopbackRouteOverrides(
      envFrom({
        AGY_MODPACK_TEST_ROUTES: JSON.stringify({
          openrouter: 'http://127.0.0.1:4001/',
          minimax: 'http://localhost:4002',
          moonshot: 'https://127.0.0.1:4003',
          zai: 'http://evil.example.com:4004',
          deepseek: 123,
        }),
      }),
    )
    expect(overrides).toEqual({
      openrouter: 'http://127.0.0.1:4001',
      minimax: 'http://localhost:4002',
    })
    expect(loopbackRouteOverrides(envFrom({ AGY_MODPACK_TEST_ROUTES: '{bad' }))).toEqual({})
  })
})

describe('judge.lib.ts', () => {
  test('buildQuestions includes screens and UI dimensions appropriately', () => {
    const uiWrite = buildQuestions('write', 'src/App.tsx', true)
    expect(Object.keys(uiWrite)).toContain('is_executable_code')
    expect(Object.keys(uiWrite)).toContain('layout')
    expect(Object.keys(uiWrite)).toContain('animation')
    expect(Object.keys(uiWrite)).toContain('accessibility')
    expect(Object.keys(uiWrite)).toContain('spec_completion')

    const nonUiTruncated = buildQuestions('write', 'src/core.ts', false)
    expect(Object.keys(nonUiTruncated)).toContain('is_executable_code')
    expect(Object.keys(nonUiTruncated)).not.toContain('layout')
    expect(Object.keys(nonUiTruncated)).not.toContain('spec_completion')

    const stopQ = buildQuestions('stop', '', true)
    expect(Object.keys(stopQ)).not.toContain('is_executable_code')
    expect(Object.keys(stopQ)).toContain('correctness')
  })

  test('chunkText splits at UTF-8 boundaries and newlines without breaking surrogate pairs', () => {
    expect(() => chunkText('hello', 3)).toThrow('chunk limit must be a whole number of at least 4')

    const emoji = '😀'.repeat(6) // 4 bytes each -> 24 bytes
    const chunks = chunkText(emoji, 10)
    expect(chunks.join('')).toBe(emoji)
    for (const chunk of chunks) {
      expect(utf8Length(chunk)).toBeLessThanOrEqual(10)
    }

    const lines = 'line1\nline2\nline3\nline4'
    const lineChunks = chunkText(lines, 12)
    expect(lineChunks.join('')).toBe(lines)
    expect(lineChunks[0]).toBe('line1\nline2\n')

    const big = 'a'.repeat(CHUNK_MAX_BYTES + 100)
    const parts = reviewParts({ route: 'write', file: 'big.ts', text: big, request: 'do x' })
    expect(parts.completenessJudged).toBe(false)
    expect(parts.states.length).toBeGreaterThan(1)
    expect(parts.states[0]?.['part']).toBe('1 of 2')
    expect(parts.states[0]?.['request']).toBeUndefined()
  })

  test('deriveVerdict, combineVerdicts, riskOf, and renderScorecard', () => {
    const cleanScore = (defect = 0.05, concern = 0.1, clean = 0.85): { type: 'score'; probabilities: Record<string, number> } => ({
      type: 'score',
      probabilities: { '0': defect, '1': concern, '2': clean },
    })

    const passAnswers: Answers = {
      is_executable_code: { type: 'noul', noul: 0.9 },
      touches_shared_state: { type: 'noul', noul: 0.1 },
      has_placeholder: { type: 'noul', noul: 0.05 },
      correctness: cleanScore(),
      spec_completion: cleanScore(),
      complexity: cleanScore(),
      slop: cleanScore(),
      concurrency: cleanScore(0.95, 0.05, 0), // ignored when touches_shared_state < 0.5
      performance: cleanScore(),
      design: cleanScore(),
    }
    expect(deriveVerdict('write', passAnswers)).toBe('PASS')

    // Not PASS if concern >= clean even when P(defect) < 0.3
    const uncertainByLikely: Answers = {
      ...passAnswers,
      design: cleanScore(0.1, 0.5, 0.4),
    }
    expect(deriveVerdict('write', uncertainByLikely)).toBe('UNCERTAIN')

    // Stop blocks only at >= 0.9, whereas write/plan fail at >= 0.7
    const borderStop: Answers = { correctness: cleanScore(0.8, 0.1, 0.1) }
    expect(deriveVerdict('stop', borderStop)).toBe('UNCERTAIN')
    expect(deriveVerdict('plan', borderStop)).toBe('FAIL')
    expect(deriveVerdict('stop', { correctness: cleanScore(0.9, 0.05, 0.05) })).toBe('FAIL')

    expect(combineVerdicts(['PASS', 'PASS'])).toBe('PASS')
    expect(combineVerdicts(['PASS', 'UNCERTAIN'])).toBe('UNCERTAIN')
    expect(combineVerdicts(['PASS', null, 'FAIL'])).toBe('FAIL')
    expect(combineVerdicts(['PASS', null])).toBeNull()

    const results: PartResult[] = [
      { model: 'jev-1.14.0', answers: { ...passAnswers, correctness: cleanScore(0.75, 0.15, 0.1) } },
      { cause: 'part 2 timed out' },
    ]
    expect(riskOf('write', results)).toBe(0.75)
    const card = renderScorecard('write', results, false)
    expect(card).toContain('correctness: material defect (P(defect)=0.75)')
    expect(card).toContain('Completeness was not judged')
    expect(card).toContain('Parts not judged: 1 of 2 (part 2 timed out).')
    expect(card).toContain('Judged by jev-1.14.0.')
  })
})

describe('judge.ts', () => {
  test('retries once on 500/502/503/504, halts on 401/403, and redacts subject & questions', async () => {
    let attempts = 0
    const receivedBodies: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        attempts += 1
        receivedBodies.push(await req.text())
        if (attempts === 1) {
          return new Response('unavailable', { status: 503 })
        }
        return new Response(
          JSON.stringify({
            model: 'jev-1.14.0',
            answers: {
              q1: { type: 'noul', noul: 0.88 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    servers.push(server)

    const env = new EnvKeys(['typesafe_key'], 'BAD_VAR')
    const envSource = envFrom({
      TYPESAFE_API_KEY: 'sk-ts-secret-key-1111111111',
      BAD_VAR: 'bad key with space',
      AGY_MODPACK_TEST_JUDGE: `http://127.0.0.1:${server.port}`,
    })
    const parsed = parse({ stop_gate: true, key_variables: 'TYPESAFE_API_KEY', judge_key_variable: 'BAD_VAR' })
    const receipts = new Receipts()
    const outbound = new Outbound({}, env)
    let stopCause: string | null = null
    const judge = judgeFor(
      parsed.config,
      env,
      outbound,
      receipts,
      null,
      (cause) => {
        stopCause = cause
      },
      loopbackJudgeOrigin(envSource),
    )
    expect(judge).not.toBeNull()
    if (judge === null) return

    const host: JudgeHost = {
      http: nodeHttp,
      clock: { now: async () => 1000 },
      env: envSource,
    }

    const ans = await ask(host, judge, { text: 'leak sk-ts-secret-key-1111111111' }, {
      q1: { type: 'noul', instructions: 'Did it leak ghp_1234567890abcdefghijklmnopqrstuvwxyz?' },
    })
    expect(attempts).toBe(2)
    expect(ans).toEqual({ kind: 'answered', answers: { q1: { type: 'noul', noul: 0.88 } }, model: 'jev-1.14.0' })
    expect(receivedBodies[0]).not.toContain('sk-ts-secret-key-1111111111')
    expect(receivedBodies[0]).not.toContain('ghp_1234567890')
    expect(receivedBodies[0]).toContain('⟦SECRET:TYPESAFE_API_KEY:REDACTED⟧')
    expect(receivedBodies[0]).toContain('⟦SECRET:GITHUB_TOKEN:REDACTED⟧')

    // Custom judge key var failure was recorded once
    const standing = receipts.standing('stop_gate')
    expect(standing.kind).toBe('running')
    if (standing.kind === 'running') {
      expect(standing.fallbacks.some((f) => f.includes('$BAD_VAR'))).toBe(true)
    }

    // 401 halts conversation and suppresses subsequent HTTP calls
    let callsAfter401 = 0
    const authHost: JudgeHost = {
      http: {
        fetch: async () => {
          callsAfter401 += 1
          return { status: 401, ok: false, headers: {}, text: 'unauthorized' }
        },
      },
      clock: { now: async () => 1000 },
      env: envSource,
    }
    const r1 = await review(authHost, judge, { route: 'stop', text: 'done' })
    expect(r1).toEqual({ kind: 'skipped', reason: 'judge request failed: HTTP 401' })
    expect(stopCause).toBe('judge request failed: HTTP 401')

    const r2 = await review(authHost, judge, { route: 'stop', text: 'done again' })
    expect(r2).toEqual({ kind: 'skipped', reason: 'judge request failed: HTTP 401' })
    expect(callsAfter401).toBe(1)
  })

  test('handles openrouter note, refusal, malformed JSON, timeout, and missing key cleanly', async () => {
    const parsed = parse({ stop_gate: true, judge_backend: 'openrouter', key_variables: '' })
    const receipts = new Receipts()
    const env = new EnvKeys(parsed.approvedKeyVariables, null)
    const outbound = new Outbound({}, env)
    const judge = judgeFor(parsed.config, env, outbound, receipts)
    expect(judge).not.toBeNull()
    if (judge === null) return

    const standing = receipts.standing('stop_gate')
    expect(standing.kind).toBe('running')
    if (standing.kind === 'running') expect(standing.note).toBe(OPENROUTER_UNCHECKED)

    const host: JudgeHost = {
      http: { fetch: async () => ({ status: 200, ok: true, headers: {}, text: '{}' }) },
      clock: { now: async () => 1000 },
      env: envFrom({}),
    }
    const noKey = await ask(host, judge, { x: '1' }, { q: { type: 'noul', instructions: 'q' } })
    expect(noKey.kind).toBe('unavailable')
    if (noKey.kind === 'unavailable') expect(noKey.reason).toContain('no usable OpenRouter key')

    // Refusal and malformed replies
    const envWithKey = new EnvKeys(['typesafe_key'], null)
    readEnvKeys(envFrom({ TYPESAFE_API_KEY: 'sk-ok' }), envWithKey)
    const client = judgeFor(
      parse({ stop_gate: true, key_variables: 'TYPESAFE_API_KEY' }).config,
      envWithKey,
      new Outbound({}, envWithKey),
      new Receipts(),
    )
    expect(client).not.toBeNull()
    if (client === null) return
    expect(client.settings.model).toBe('jev-1.14.0')

    const refusalHost: JudgeHost = {
      http: {
        fetch: async () => ({
          status: 200,
          ok: true,
          headers: {},
          text: JSON.stringify({ model: 'jev-1.14.0', answers: { q: { type: 'refusal' } } }),
        }),
      },
      clock: { now: async () => 1000 },
      env: envFrom({ TYPESAFE_API_KEY: 'sk-ok' }),
    }
    expect(await ask(refusalHost, client, { x: '1' }, { q: { type: 'noul', instructions: 'q' } })).toEqual({
      kind: 'unavailable',
      reason: 'judge refused to answer',
    })

    const badJsonHost: JudgeHost = {
      http: { fetch: async () => ({ status: 200, ok: true, headers: {}, text: '<html>502</html>' }) },
      clock: { now: async () => 1000 },
      env: envFrom({ TYPESAFE_API_KEY: 'sk-ok' }),
    }
    expect(await ask(badJsonHost, client, { x: '1' }, { q: { type: 'noul', instructions: 'q' } })).toEqual({
      kind: 'unavailable',
      reason: 'judge answer was malformed',
    })

    let now = 0
    const timeoutHost: JudgeHost = {
      http: {
        fetch: async () => {
          now += DEADLINE_MS + 1
          throw new Error('aborted')
        },
      },
      clock: { now: async () => now },
      env: envFrom({ TYPESAFE_API_KEY: 'sk-ok' }),
    }
    expect(await ask(timeoutHost, client, { x: '1' }, { q: { type: 'noul', instructions: 'q' } })).toEqual({
      kind: 'unavailable',
      reason: 'judge request timed out',
    })
  })

  test('ask() and review() redact secrets and approved env keys inside thrown fetch Error messages', async () => {
    const envWithKey = new EnvKeys(['typesafe_key'], null)
    readEnvKeys(envFrom({ TYPESAFE_API_KEY: 'sk-ok-secret-1234567890' }), envWithKey)
    const client = judgeFor(
      parse({ stop_gate: true, key_variables: 'TYPESAFE_API_KEY' }).config,
      envWithKey,
      new Outbound({}, envWithKey),
      new Receipts(),
    )
    expect(client).not.toBeNull()
    if (client === null) return

    const throwingHost: JudgeHost = {
      http: {
        fetch: async () => {
          throw new Error('request failed for sk-ok-secret-1234567890 and ghp_1234567890abcdefghijklmnopqrstuvwxyz')
        },
      },
      clock: { now: async () => 1000 },
      env: envFrom({ TYPESAFE_API_KEY: 'sk-ok-secret-1234567890' }),
    }

    const askRes = await ask(throwingHost, client, { x: '1' }, { q: { type: 'noul', instructions: 'q' } })
    expect(askRes.kind).toBe('unavailable')
    if (askRes.kind === 'unavailable') {
      expect(askRes.reason).not.toContain('sk-ok-secret-1234567890')
      expect(askRes.reason).not.toContain('ghp_1234567890')
      expect(askRes.reason).toContain('⟦SECRET:TYPESAFE_API_KEY:REDACTED⟧')
      expect(askRes.reason).toContain('⟦SECRET:GITHUB_TOKEN:REDACTED⟧')
    }

    const reviewRes = await review(throwingHost, client, { route: 'stop', text: 'done' })
    expect(reviewRes.kind).toBe('skipped')
    if (reviewRes.kind === 'skipped') {
      expect(reviewRes.reason).not.toContain('sk-ok-secret-1234567890')
      expect(reviewRes.reason).not.toContain('ghp_1234567890')
      expect(reviewRes.reason).toContain('⟦SECRET:TYPESAFE_API_KEY:REDACTED⟧')
      expect(reviewRes.reason).toContain('⟦SECRET:GITHUB_TOKEN:REDACTED⟧')
    }
  })
})
