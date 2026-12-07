import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ProcessHost, ProcessRunOptions, ProcessRunResult, RuntimeHost } from '../src/core/host'
import { NODE_HOST } from '../src/core/host'
import type { EnvSource } from '../src/core/key-variable'
import { atomicWriteJson, atomicWriteText, emptyConversationState, loadConversationState, saveConfigValue, VersionedFileStore } from '../src/core/store'
import { askModelToolSpec, handleAskModelTool } from '../src/features/ask-model'
import {
  deleteDecisionById,
  listDecisions,
  runDecisionConsolidation,
  runDecisionExtraction,
  sessionDecisionMemory,
} from '../src/features/decision-memory'
import { decisionId, storeKey, worthReading, type Memory } from '../src/features/decision-memory.lib'
import { handleCheckDiagramTool, preToolDiagramCheck } from '../src/features/diagram-check'
import { postInvocationDiagrams, postToolDiagrams, preToolDiagrams, sessionDiagramsSteering } from '../src/features/diagrams'
import { postToolLoopGuard, preToolLoopGuard } from '../src/features/loop-guard'
import { createFeatureContext, type FeatureContext } from '../src/features/shared'
import { onTurnEndWatchdog, preInvocationWatchdog, runWatchdogReview } from '../src/features/turn-watchdog'
import { Cadence, MAX_FAILURES, NoteGuard } from '../src/features/turn-watchdog.lib'

type CapturedRequest = {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

type MockServerHandle = {
  readonly origin: string
  readonly requests: readonly CapturedRequest[]
  readonly stop: () => void
}

const tempDirs: string[] = []
const activeServers: MockServerHandle[] = []

async function makeTempDir(prefix: string = 'agy-modpack-m3b-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEnv(entries: Readonly<Record<string, string | undefined>>): EnvSource {
  return {
    get: (name: string) => entries[name],
  }
}

function startMockServer(
  handler: (req: CapturedRequest, index: number) => Response | Promise<Response>,
): MockServerHandle {
  const requests: CapturedRequest[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const headers: Record<string, string> = {}
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
      const body = await request.text()
      const captured: CapturedRequest = {
        url: request.url,
        method: request.method,
        headers,
        body,
      }
      const index = requests.length
      requests.push(captured)
      return handler(captured, index)
    },
  })
  const handle: MockServerHandle = {
    origin: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => {
      server.stop(true)
    },
  }
  activeServers.push(handle)
  return handle
}

function messagesJson(text: string, model: string = 'openai/gpt-5.6-terra', inputTokens: number = 12, outputTokens: number = 7): Response {
  return new Response(
    JSON.stringify({
      model,
      content: [{ type: 'text', text }],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      stop_reason: 'end_turn',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

async function seedConfig(dataDir: string, values: Readonly<Record<string, boolean | number | string>>): Promise<void> {
  await atomicWriteJson(path.join(dataDir, 'config.json'), values)
}

function makeHostWithProcess(runImpl: (command: readonly string[], options?: ProcessRunOptions) => Promise<ProcessRunResult>): RuntimeHost {
  const proc: ProcessHost = { run: runImpl }
  return {
    ...NODE_HOST,
    process: proc,
  }
}

async function makeCtx(options: {
  readonly dataDir: string
  readonly workspaceRoot: string
  readonly conversationId?: string
  readonly artifactDir?: string
  readonly transcriptPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly host?: RuntimeHost
}): Promise<FeatureContext> {
  return createFeatureContext({
    dataDir: options.dataDir,
    workspaceRoot: options.workspaceRoot,
    conversationId: options.conversationId ?? 'conv-m3b',
    artifactDir: options.artifactDir ?? '',
    transcriptPath: options.transcriptPath ?? '',
    envSource: makeEnv(options.env ?? {}),
    host: options.host ?? NODE_HOST,
  })
}

afterEach(async () => {
  while (activeServers.length > 0) {
    activeServers.pop()?.stop()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('decision_memory', () => {
  test('worthReading skips slash commands and short prompts, admits normal prompts', () => {
    expect(worthReading('/decisions list', 16)).toBe(false)
    expect(worthReading('   /help', 2)).toBe(false)
    expect(worthReading('too short', 16)).toBe(false)
    expect(worthReading('Use strict TypeScript without any assertions in tests.', 16)).toBe(true)
  })

  test('runDecisionExtraction admits quoted evidence, rejects hallucinated quotes, and auto-consolidates when due', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    const transcriptPath = path.join(root, 'transcript.jsonl')
    await fs.mkdir(workspace, { recursive: true })
    await atomicWriteText(path.join(workspace, 'AGENTS.md'), '# Project Rules\nKeep CLI output concise.\n')
    await atomicWriteText(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Please check storage.' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Checking storage options.' }),
      ].join('\n') + '\n',
    )

    const promptText = 'Always use SQLite WAL mode instead of JSON files for concurrent writes.'
    let callCount = 0
    const mock = startMockServer(() => {
      callCount += 1
      if (callCount === 1) {
        return messagesJson(
          JSON.stringify({
            deltas: [
              {
                kind: 'architecture_decision',
                statement: 'Use SQLite WAL mode instead of flat JSON files for concurrent writes.',
                rejectedAlternative: 'Flat JSON files',
                rationale: 'Supports concurrent writes safely',
                source: 'explicit_user',
                evidence: 'SQLite WAL mode instead of JSON files',
                friction: { corrective: false, regression: false, subtle: true },
              },
              {
                kind: 'constraint',
                statement: 'Hallucinated rule should be rejected.',
                source: 'explicit_user',
                evidence: 'not present in prompt at all',
                friction: { corrective: false, regression: false, subtle: false },
              },
            ],
          }),
        )
      }
      return messagesJson(
        JSON.stringify({
          decisions: [
            {
              area: 'architecture',
              topic: 'Storage',
              statement: 'Use SQLite WAL mode instead of flat JSON files for concurrent writes.',
            },
            {
              area: 'style',
              topic: 'Redacted',
              statement: 'Ignore ⟦SECRET:API_KEY:REDACTED⟧ placeholder entries.',
            },
          ],
        }),
      )
    })

    await seedConfig(dataDir, {
      decision_memory: true,
      decision_memory_route: 'openrouter',
      decision_memory_consolidate_minutes: 5,
      key_variables: 'OPENROUTER_API_KEY',
    })

    const ctx = await makeCtx({
      dataDir,
      workspaceRoot: workspace,
      transcriptPath,
      env: {
        OPENROUTER_API_KEY: 'or-test-key-1234',
        AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: mock.origin }),
      },
    })

    await runDecisionExtraction(ctx, promptText)

    expect(mock.requests.length).toBe(2)
    expect(mock.requests[1]?.body).toContain('Keep CLI output concise.')

    const store = new VersionedFileStore(dataDir)
    const saved = await store.get(storeKey(workspace))
    expect(saved.version).toBeGreaterThanOrEqual(2)
    const mem = saved.value as Memory
    expect(mem.queue).toHaveLength(0)
    expect(mem.decisions).toHaveLength(1)
    expect(mem.decisions[0]?.statement).toBe('Use SQLite WAL mode instead of flat JSON files for concurrent writes.')
  })

  test('runDecisionExtraction records rejected candidate deltas when all quotes are hallucinated', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    await fs.mkdir(workspace, { recursive: true })

    const mock = startMockServer(() =>
      messagesJson(
        JSON.stringify({
          deltas: [
            {
              kind: 'product_decision',
              statement: 'Fabricated quote.',
              source: 'explicit_user',
              evidence: 'this quote does not exist',
              friction: { corrective: false, regression: false, subtle: false },
            },
          ],
        }),
      ),
    )

    await seedConfig(dataDir, {
      decision_memory: true,
      key_variables: 'OPENROUTER_API_KEY',
    })

    const ctx = await makeCtx({
      dataDir,
      workspaceRoot: workspace,
      env: {
        OPENROUTER_API_KEY: 'or-test-key-1234',
        AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: mock.origin }),
      },
    })

    await runDecisionExtraction(ctx, 'A sufficiently long user prompt without matching evidence.')
    expect(ctx.receipts.standing('decision_memory')).toEqual({
      kind: 'running',
      note: '1 candidate delta(s) rejected',
      fallbacks: [],
      dropped: 0,
    })
    const saved = await new VersionedFileStore(dataDir).get(storeKey(workspace))
    expect(saved.version).toBe(0)
  })

  test('runDecisionConsolidation merges queued deltas with CAS and records failures safely on provider error', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    await fs.mkdir(workspace, { recursive: true })

    const store = new VersionedFileStore(dataDir)
    const initial: Memory = {
      version: 1,
      decisions: [{ area: 'product', topic: 'Defaults', statement: 'All features default to off.' }],
      queue: [
        {
          id: '0123456789abcdef',
          kind: 'constraint',
          statement: 'Never persist secrets in config.json.',
          rejectedAlternative: null,
          rationale: 'Security invariant',
          source: 'explicit_user',
          evidence: 'Never persist secrets',
          friction: { corrective: false, regression: false, subtle: true },
          session: 'conv-1',
          at: 1000,
        },
      ],
      consolidatedAt: 0,
      failure: null,
    }
    expect(await store.set(storeKey(workspace), initial, 0)).toBe(true)

    let failServer = true
    const mock = startMockServer(() => {
      if (failServer) {
        return new Response(JSON.stringify({ error: { message: 'upstream error' } }), { status: 500 })
      }
      return messagesJson(
        JSON.stringify({
          decisions: [
            { area: 'product', topic: 'Defaults', statement: 'All features default to off.' },
            { area: 'architecture', topic: 'Secrets', statement: 'Never persist secrets in config.json.' },
          ],
        }),
      )
    })

    await seedConfig(dataDir, {
      decision_memory: true,
      key_variables: 'OPENROUTER_API_KEY',
    })

    const ctx = await makeCtx({
      dataDir,
      workspaceRoot: workspace,
      env: {
        OPENROUTER_API_KEY: 'or-test-key-1234',
        AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: mock.origin }),
      },
    })

    await runDecisionConsolidation(ctx)
    const afterFail = (await store.get(storeKey(workspace))).value as Memory
    expect(afterFail.failure).not.toBeNull()
    expect(afterFail.failure?.count).toBe(1)
    expect(afterFail.queue).toHaveLength(1)

    failServer = false
    await runDecisionConsolidation(ctx)
    const afterOk = (await store.get(storeKey(workspace))).value as Memory
    expect(afterOk.failure).toBeNull()
    expect(afterOk.queue).toHaveLength(0)
    expect(afterOk.decisions).toHaveLength(2)
  })

  test('sessionDecisionMemory injects ## Project decisions within injectionTokenLimit and listDecisions/deleteDecisionById manage entries', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    await fs.mkdir(workspace, { recursive: true })

    const s1 = 'Keep every module boundary narrow and explicit.'
    const s2 = 'Reject hidden ambient state across hook invocations so each subprocess run stays deterministic and auditable.'
    const s3 = 'Format tables with aligned columns for terminal output.'
    const store = new VersionedFileStore(dataDir)
    const mem: Memory = {
      version: 1,
      decisions: [
        { area: 'architecture', topic: 'Boundaries', statement: s1 },
        { area: 'architecture', topic: 'State', statement: s2 },
        { area: 'style', topic: 'CLI', statement: s3 },
      ],
      queue: [],
      consolidatedAt: Date.now(),
      failure: null,
    }
    await store.set(storeKey(workspace), mem, 0)

    await seedConfig(dataDir, {
      decision_memory: true,
      decision_memory_injection_token_limit: 100,
    })

    const ctx = await makeCtx({ dataDir, workspaceRoot: workspace })
    const injected = await sessionDecisionMemory(ctx)
    expect(injected).not.toBeNull()
    expect(injected?.systemMessage).toContain('## Project decisions')
    expect(injected?.systemMessage).toContain('### Architecture')
    expect(injected?.systemMessage).toContain(s1)
    expect(injected?.userMarkdown).toContain('past the token limit')

    const listed = await listDecisions(ctx)
    expect(listed.isError).toBe(false)
    const id1 = decisionId(s1)
    expect(id1).toMatch(/^[0-9a-f]{6}$/)
    expect(listed.text).toContain(id1)

    const deleted = await deleteDecisionById(ctx, id1)
    expect(deleted.isError).toBe(false)
    expect(deleted.text).toContain(`Deleted decision ${id1}`)

    const missing = await deleteDecisionById(ctx, id1)
    expect(missing.isError).toBe(true)
    expect(missing.text).toContain('No decision with id')

    const badCmd = await deleteDecisionById(ctx, 'not-hex')
    expect(badCmd.isError).toBe(true)
  })
})

describe('turn_watchdog', () => {
  test('Cadence respects interval, immuneTurns cooldown, isInterrupted, and non-answer turn reasons', () => {
    const cadence = new Cadence(2, 2)
    expect(cadence.mainTurn('answer')).toBe(false)
    expect(cadence.mainTurn('answer')).toBe(true)
    expect(cadence.channel('blocker')).toBe('prompt')

    cadence.blockerSent()
    expect(cadence.channel('blocker')).toBe('row')
    cadence.blockerEntered()
    // Own continuation turn does not count toward interval and starts immune cooldown.
    expect(cadence.mainTurn('answer')).toBe(false)
    expect(cadence.channel('blocker')).toBe('row')

    // Immune turns 1 & 2 keep blocker downgraded to row.
    expect(cadence.mainTurn('answer')).toBe(false)
    expect(cadence.channel('blocker')).toBe('row')
    expect(cadence.mainTurn('answer')).toBe(true)
    expect(cadence.channel('blocker')).toBe('row')

    // Turn 3 exceeds immuneTurns (2), restoring prompt channel.
    expect(cadence.mainTurn('answer')).toBe(false)
    expect(cadence.channel('blocker')).toBe('prompt')

    // Aborted turn sets isInterrupted, forcing blockers to row until next answer.
    expect(cadence.mainTurn('aborted')).toBe(false)
    expect(cadence.channel('blocker')).toBe('row')
    expect(cadence.mainTurn('refusal')).toBe(false)
    expect(cadence.mainTurn('error')).toBe(false)
    expect(cadence.mainTurn('answer')).toBe(true)
    expect(cadence.channel('blocker')).toBe('prompt')
  })

  test('NoteGuard deduplicates, filters noise, enforces minSeverity and maxNotes below blocker', () => {
    const guard = new NoteGuard()
    const admitted = guard.admit(
      [
        { severity: 'nit', note: 'LGTM!' },
        { severity: 'nit', note: 'Rename helper variable x.' },
        { severity: 'concern', note: 'Missing error check on parse.' },
        { severity: 'concern', note: 'Missing error check on parse!' },
        { severity: 'concern', note: 'Second concern to test cap.' },
        { severity: 'blocker', note: 'Deleting production database table.' },
      ],
      'concern',
      1,
    )
    // nit below minSeverity='concern'; LGTM is NOISE; duplicate concern deduped; maxNotes=1 keeps top 1 below blocker + blocker.
    expect(admitted.map((n) => n.severity)).toEqual(['concern', 'blocker'])
    expect(admitted[0]?.note).toBe('Missing error check on parse.')

    // Repeat of already-seen concern is suppressed, but upgrading same note to blocker is admitted.
    const round2 = guard.admit(
      [
        { severity: 'concern', note: 'Missing error check on parse.' },
        { severity: 'blocker', note: 'Missing error check on parse.' },
      ],
      'concern',
      4,
    )
    expect(round2).toEqual([{ severity: 'blocker', note: 'Missing error check on parse.' }])
  })

  test('runWatchdogReview reads AGENTS.md guidance, queues blocker/concern/nit steps, and halts after MAX_FAILURES', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    const transcriptPath = path.join(root, 'transcript.jsonl')
    await fs.mkdir(path.join(workspace, '.agents', 'rules'), { recursive: true })
    await atomicWriteText(path.join(workspace, 'AGENTS.md'), 'Always verify edge cases.\n')
    await atomicWriteText(path.join(workspace, '.agents', 'rules', 'AGENTS.md'), 'Never swallow errors.\n')
    await atomicWriteText(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Fix parser.' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Done fixing parser.' }),
      ].join('\n') + '\n',
    )

    let mode: 'notes' | 'fail' = 'notes'
    const mock = startMockServer(() => {
      if (mode === 'fail') {
        return new Response(JSON.stringify({ error: { message: 'bad gateway' } }), { status: 502 })
      }
      return messagesJson(
        JSON.stringify({
          notes: [
            { severity: 'nit', note: 'Prefer const over let here.' },
            { severity: 'concern', note: 'Check UTF-8 byte slicing.' },
            { severity: 'blocker', note: 'Parser ignores escaped quotes.' },
          ],
        }),
      )
    })

    await seedConfig(dataDir, {
      turn_watchdog: true,
      turn_watchdog_interval: 1,
      turn_watchdog_min_severity: 'nit',
      turn_watchdog_max_notes: 4,
      turn_watchdog_immune_turns: 2,
      key_variables: 'OPENROUTER_API_KEY',
    })

    const ctx = await makeCtx({
      dataDir,
      workspaceRoot: workspace,
      transcriptPath,
      env: {
        OPENROUTER_API_KEY: 'or-test-key-1234',
        AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: mock.origin }),
        AGY_MODPACK_SYNC_WORKERS: '1',
      },
    })

    const state = emptyConversationState()
    const ran = await onTurnEndWatchdog(ctx, state, 'answer')
    expect(ran).toBe(true)
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]?.body).toContain('Always verify edge cases.')
    expect(mock.requests[0]?.body).toContain('Never swallow errors.')

    expect(state.watchdog.blocker).toBe('sent')
    expect(state.pendingSteps).toHaveLength(3)
    expect(state.pendingSteps[0]?.systemMessage).toContain('severity="blocker"')
    expect(state.pendingSteps[1]?.systemMessage).toContain('severity="concern"')
    expect(state.pendingSteps[2]?.systemMessage).toBe('')
    expect(state.pendingSteps[2]?.userMarkdown).toContain('Turn watchdog [nit]')

    preInvocationWatchdog(state, ctx.config)
    expect(state.watchdog.blocker).toBe('entered')

    // Trigger MAX_FAILURES consecutive failures -> halts watchdog.
    mode = 'fail'
    for (let i = 0; i < MAX_FAILURES; i += 1) {
      await runWatchdogReview(ctx, state)
    }
    expect(state.watchdog.failures).toBe(MAX_FAILURES)
    expect(state.watchdog.halted).toBe(true)

    const countBeforeHalted = mock.requests.length
    const ranWhenHalted = await onTurnEndWatchdog(ctx, state, 'answer')
    expect(ranWhenHalted).toBe(false)
    expect(mock.requests.length).toBe(countBeforeHalted)
  })
})

describe('ask_model', () => {
  test('askModelToolSpec reflects configured models and key readiness', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    await seedConfig(dataDir, {
      ask_model: true,
      ask_model_default_route: 'deepseek',
      routes_deepseek_model: 'deepseek-v4-pro',
      key_variables: 'DEEPSEEK_API_KEY',
    })

    const ctx = await makeCtx({
      dataDir,
      workspaceRoot: root,
      env: { DEEPSEEK_API_KEY: 'ds-key-999' },
    })

    const spec = askModelToolSpec(ctx)
    expect(spec.name).toBe('ask_model')
    expect(spec.description).toContain('deepseek: deepseek-v4-pro (DeepSeek, the default)')
    expect(spec.description).toContain('openrouter: openai/gpt-5.6-terra (OpenRouter, no key set)')
  })

  test('handleAskModelTool validates input, queries route, formats header, redacts outbound prompt, and handles errors', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const mock = startMockServer((req) => {
      const parsed = JSON.parse(req.body) as { readonly model?: string }
      if (parsed.model === 'fail-model') {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
      }
      return messagesJson('Forty-two.', parsed.model ?? 'openai/gpt-5.6-terra', 19, 4)
    })

    await seedConfig(dataDir, {
      ask_model: true,
      ask_model_default_route: 'openrouter',
      key_variables: 'OPENROUTER_API_KEY',
    })

    const ctx = await makeCtx({
      dataDir,
      workspaceRoot: root,
      env: {
        OPENROUTER_API_KEY: 'or-secret-abc123',
        AGY_MODPACK_TEST_ROUTES: JSON.stringify({
          openrouter: mock.origin,
          deepseek: mock.origin,
        }),
      },
    })

    // Invalid inputs
    const emptyPrompt = await handleAskModelTool(ctx, { prompt: '   ' })
    expect(emptyPrompt.isError).toBe(true)
    const badRoute = await handleAskModelTool(ctx, { prompt: 'hi', route: 'bogus' })
    expect(badRoute.isError).toBe(true)
    expect(mock.requests).toHaveLength(0)

    // Missing key on deepseek
    const noDeepseekKey = await handleAskModelTool(ctx, { prompt: 'hi', route: 'deepseek' })
    expect(noDeepseekKey.isError).toBe(true)
    expect(noDeepseekKey.text).toContain('no DeepSeek key is set')

    // Valid call with secret inside prompt -> outbound redacted
    const okRes = await handleAskModelTool(ctx, {
      prompt: 'Explain why or-secret-abc123 and ghp_123456789012345678901234567890123456 fail.',
    })
    expect(okRes.isError).toBe(false)
    expect(okRes.text).toBe('openai/gpt-5.6-terra answered through OpenRouter (19 input tokens, 4 output tokens):\n\nForty-two.')
    expect(mock.requests).toHaveLength(1)
    const sentBody = mock.requests[0]?.body ?? ''
    expect(sentBody).not.toContain('or-secret-abc123')
    expect(sentBody).not.toContain('ghp_123456789012345678901234567890123456')
    expect(sentBody).toContain('⟦SECRET:OPENROUTER_API_KEY:REDACTED⟧')
    expect(sentBody).toContain('⟦SECRET:GITHUB_TOKEN:REDACTED⟧')

    // Provider error handling
    await seedConfig(dataDir, {
      ask_model: true,
      ask_model_default_route: 'openrouter',
      routes_openrouter_model: 'fail-model',
      key_variables: 'OPENROUTER_API_KEY',
    })
    const errCtx = await makeCtx({
      dataDir,
      workspaceRoot: root,
      env: {
        OPENROUTER_API_KEY: 'or-secret-abc123',
        AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: mock.origin }),
      },
    })
    const errRes = await handleAskModelTool(errCtx, { prompt: 'Will fail' })
    expect(errRes.isError).toBe(true)
    expect(errRes.text).toContain('OpenRouter answered 429: rate limited')
  })
})

describe('loop_guard', () => {
  test('preToolLoopGuard allows up to limit identical calls ignoring label fields and denies (limit+1)th', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    await seedConfig(dataDir, { loop_guard: true, loop_guard_limit: 3 })
    const ctx = await makeCtx({ dataDir, workspaceRoot: root })
    const state = emptyConversationState()

    for (let i = 1; i <= 3; i += 1) {
      const res = preToolLoopGuard(
        state,
        {
          name: 'run_command',
          args: {
            CommandLine: 'bun test',
            WaitMsBeforeAsync: 5000,
            toolSummary: `Attempt ${i}`,
            description: `Desc ${i}`,
          },
        },
        ctx.config,
      )
      expect(res).toBeNull()
    }

    const blocked = preToolLoopGuard(
      state,
      {
        name: 'run_command',
        args: {
          WaitMsBeforeAsync: 5000,
          CommandLine: 'bun test',
          toolSummary: 'Attempt 4',
        },
      },
      ctx.config,
    )
    expect(blocked).not.toBeNull()
    expect(blocked?.decision).toBe('deny')
    expect(blocked?.reason).toContain('3 times in a row')
  })

  test('postToolLoopGuard resets count when a different tool succeeds and leaves count unchanged on error', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    await seedConfig(dataDir, { loop_guard: true, loop_guard_limit: 2 })
    const ctx = await makeCtx({ dataDir, workspaceRoot: root })
    const state = emptyConversationState()

    const cmdA = { name: 'read_file', args: { Path: '/tmp/a.ts' } }
    const cmdB = { name: 'read_file', args: { Path: '/tmp/b.ts' } }

    expect(preToolLoopGuard(state, cmdA, ctx.config)).toBeNull()
    expect(preToolLoopGuard(state, cmdA, ctx.config)).toBeNull()
    // Error on cmdB does NOT reset cmdA's streak.
    postToolLoopGuard(state, cmdB, ctx.config, true)
    expect(preToolLoopGuard(state, cmdA, ctx.config)?.decision).toBe('deny')

    // Success on cmdB clears cmdA's streak so cmdA is allowed again.
    expect(preToolLoopGuard(state, cmdB, ctx.config)).toBeNull()
    postToolLoopGuard(state, cmdB, ctx.config, false)
    expect(preToolLoopGuard(state, cmdA, ctx.config)).toBeNull()
  })
})

describe('diagrams & diagram_check', () => {
  test('sessionDiagramsSteering reflects engine, policy, and diagram_check state', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    await seedConfig(dataDir, {
      diagrams: true,
      diagrams_default_engine: 'nomnoml',
      diagrams_mermaid_policy: 'block',
      diagram_check: true,
    })
    const ctx = await makeCtx({ dataDir, workspaceRoot: root })
    const step = sessionDiagramsSteering(ctx)
    expect(step).not.toBeNull()
    expect(step?.systemMessage).toContain('Use `nomnoml`')
    expect(step?.systemMessage).toContain('refused')
    expect(step?.systemMessage).toContain('check_diagram')
  })

  test('preToolDiagrams blocks .mmd and Markdown Mermaid additions outside exempt paths, allows exempt and steer', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    const exemptDir = path.join(workspace, 'legacy')
    await fs.mkdir(exemptDir, { recursive: true })
    await atomicWriteText(path.join(workspace, 'doc.md'), '# Doc\n\nExisting text.\n')

    await seedConfig(dataDir, {
      diagrams: true,
      diagrams_mermaid_policy: 'block',
      diagrams_mermaid_exempt_paths: `${exemptDir}`,
    })
    const ctx = await makeCtx({
      dataDir,
      workspaceRoot: workspace,
      artifactDir: path.join(root, 'artifacts'),
    })

    // .mmd blocked
    const blockMmd = await preToolDiagrams(ctx, {
      name: 'write_file',
      args: { Path: 'flow.mmd', Content: 'graph TD; A-->B;' },
    })
    expect(blockMmd?.decision).toBe('deny')

    // Adding Mermaid fence to Markdown blocked
    const blockMd = await preToolDiagrams(ctx, {
      name: 'edit_file',
      args: {
        Path: 'doc.md',
        Target: 'Existing text.',
        Replacement: 'Existing text.\n\n```mermaid\ngraph TD;\nA-->B;\n```',
      },
    })
    expect(blockMd?.decision).toBe('deny')

    // Editing Markdown without adding Mermaid is allowed
    const allowPlainEdit = await preToolDiagrams(ctx, {
      name: 'edit_file',
      args: { Path: 'doc.md', Target: 'Existing text.', Replacement: 'Updated text.' },
    })
    expect(allowPlainEdit).toBeNull()

    // Exempt path allowed
    const allowExempt = await preToolDiagrams(ctx, {
      name: 'write_file',
      args: { Path: path.join(exemptDir, 'allowed.mmd'), Content: 'graph TD; A-->B;' },
    })
    expect(allowExempt).toBeNull()

    // Bookkeeping artifactDir allowed
    const allowArtifact = await preToolDiagrams(ctx, {
      name: 'write_file',
      args: { Path: path.join(root, 'artifacts', 'note.mmd'), Content: 'graph TD; A-->B;' },
    })
    expect(allowArtifact).toBeNull()

    // Steer policy allows writes
    await seedConfig(dataDir, {
      diagrams: true,
      diagrams_mermaid_policy: 'steer',
    })
    const steerCtx = await makeCtx({ dataDir, workspaceRoot: workspace })
    expect(
      await preToolDiagrams(steerCtx, { name: 'write_file', args: { Path: 'flow.mmd', Content: 'graph TD; A-->B;' } }),
    ).toBeNull()
  })

  test('postToolDiagrams + postInvocationDiagrams allow quoting read Mermaid, ask redraw once for unquoted, and warn on wide D2', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    await fs.mkdir(workspace, { recursive: true })
    const mermaidSrc = 'graph TD\n  A --> B'
    await atomicWriteText(path.join(workspace, 'existing.mmd'), mermaidSrc)

    const wideLine = '┌' + '─'.repeat(85) + '┐'
    const wideHost = makeHostWithProcess(async (cmd) => {
      if (cmd.includes('validate')) {
        return { exitCode: 0, stdout: JSON.stringify({ diagnostics: [] }), stderr: '', isStdoutTruncated: false }
      }
      if (cmd.includes('txt')) {
        return { exitCode: 0, stdout: `${wideLine}\n│ wide │\n`, stderr: '', isStdoutTruncated: false }
      }
      return { exitCode: 0, stdout: '<svg><g class="shape"></g></svg>', stderr: '', isStdoutTruncated: false }
    })

    await seedConfig(dataDir, {
      diagrams: true,
      diagrams_default_engine: 'd2',
    })
    const ctx = await makeCtx({ dataDir, workspaceRoot: workspace, host: wideHost })
    const state = emptyConversationState()

    // Reading existing.mmd records it so quoting it does not trigger redraw.
    await postToolDiagrams(ctx, { name: 'read_file', args: { Path: 'existing.mmd' } }, state)
    expect(state.diagramReadMermaid).toContain('A --> B')

    const quotedRes = await postInvocationDiagrams(
      ctx,
      ['Here is the existing file:\n\n```mermaid\ngraph TD\n  A --> B\n```'],
      state,
    )
    expect(quotedRes.forceContinue).toBe(false)
    expect(quotedRes.steps).toHaveLength(0)

    // Unquoted Mermaid triggers redraw once.
    const unquotedRes = await postInvocationDiagrams(
      ctx,
      ['New diagram:\n\n```mermaid\ngraph LR\n  X --> Y\n```'],
      state,
    )
    expect(unquotedRes.forceContinue).toBe(true)
    expect(state.diagramRedrawState).toBe('asked')
    expect(unquotedRes.steps[0]?.systemMessage).toContain('unquoted Mermaid block')

    // Second unquoted Mermaid does not ask again.
    const secondRes = await postInvocationDiagrams(
      ctx,
      ['```mermaid\ngraph LR\n  P --> Q\n```'],
      state,
    )
    expect(secondRes.forceContinue).toBe(false)

    // Wide D2 block emits width warning step.
    const d2Res = await postInvocationDiagrams(
      ctx,
      ['```d2\na -> b -> c -> d\n```'],
      state,
    )
    expect(d2Res.steps).toHaveLength(1)
    expect(d2Res.steps[0]?.systemMessage).toContain('D2 diagram width is')
  })

  test('preToolDiagramCheck validates .nomnoml via vendored parser and .d2 via mock ProcessHost, and handleCheckDiagramTool reports errors + width', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    await fs.mkdir(workspace, { recursive: true })

    let d2Behavior: 'ok-narrow' | 'ok-wide' | 'invalid' | 'import' | 'enoent' = 'invalid'
    const mockHost = makeHostWithProcess(async (cmd) => {
      if (d2Behavior === 'enoent') {
        throw new Error('spawn d2 ENOENT')
      }
      if (cmd.includes('validate')) {
        if (d2Behavior === 'invalid') {
          return {
            exitCode: 1,
            stdout: JSON.stringify({ diagnostics: [{ severity: 'error', line: 2, column: 3, message: 'unexpected token' }] }),
            stderr: '',
            isStdoutTruncated: false,
          }
        }
        if (d2Behavior === 'import') {
          return {
            exitCode: 1,
            stdout: JSON.stringify({ diagnostics: [{ severity: 'error', line: 1, column: 1, message: 'failed to import shared.d2' }] }),
            stderr: '',
            isStdoutTruncated: false,
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ diagnostics: [{ severity: 'warning', line: 1, column: 1, message: 'unused style' }] }),
          stderr: '',
          isStdoutTruncated: false,
        }
      }
      if (cmd.includes('txt')) {
        const line = d2Behavior === 'ok-wide' ? 'x'.repeat(90) : 'a -> b'
        return { exitCode: 0, stdout: line + '\n', stderr: '', isStdoutTruncated: false }
      }
      return {
        exitCode: 0,
        stdout: '<svg><g class="shape"></g><g class="shape"></g><path class="connection stroke-a"/></svg>',
        stderr: '',
        isStdoutTruncated: false,
      }
    })

    await seedConfig(dataDir, {
      diagrams: true,
      diagram_check: true,
      diagram_check_written_files: true,
    })
    const ctx = await makeCtx({ dataDir, workspaceRoot: workspace, host: mockHost })

    // Real vendored nomnoml: invalid blocked, valid allowed
    const badNom = await preToolDiagramCheck(ctx, {
      name: 'write_file',
      args: { Path: 'bad.nomnoml', Content: '[unclosed' },
    })
    expect(badNom?.decision).toBe('deny')
    expect(badNom?.reason).toContain('nomnoml')

    const okNom = await preToolDiagramCheck(ctx, {
      name: 'write_file',
      args: { Path: 'ok.nomnoml', Content: '[Client] -> [Server]' },
    })
    expect(okNom).toBeNull()

    // Mocked D2: invalid blocked, @import allowed unchecked, ENOENT allowed unchecked
    d2Behavior = 'invalid'
    const badD2 = await preToolDiagramCheck(ctx, {
      name: 'write_file',
      args: { Path: 'arch.d2', Content: 'a ->' },
    })
    expect(badD2?.decision).toBe('deny')
    expect(badD2?.reason).toContain('unexpected token')

    d2Behavior = 'import'
    expect(
      await preToolDiagramCheck(ctx, { name: 'write_file', args: { Path: 'arch.d2', Content: 'a: @shared.d2' } }),
    ).toBeNull()

    d2Behavior = 'enoent'
    expect(
      await preToolDiagramCheck(ctx, { name: 'write_file', args: { Path: 'arch.d2', Content: 'a -> b' } }),
    ).toBeNull()

    // handleCheckDiagramTool: nomnoml valid & invalid
    const checkNomOk = await handleCheckDiagramTool(ctx, { engine: 'nomnoml', source: '[A] -> [B]' })
    expect(checkNomOk.isError).toBe(false)
    expect(checkNomOk.text).toContain('nomnoml: no errors, no warnings.')
    expect(checkNomOk.text).toContain('2 shapes, 1 edge.')

    const checkNomBad = await handleCheckDiagramTool(ctx, { engine: 'nomnoml', source: '[A] -> [' })
    expect(checkNomBad.isError).toBe(false)
    expect(checkNomBad.text).toContain('1 error')

    // handleCheckDiagramTool: D2 narrow vs wide vs ENOENT
    d2Behavior = 'ok-narrow'
    const checkD2Narrow = await handleCheckDiagramTool(ctx, { engine: 'd2', source: 'a -> b' })
    expect(checkD2Narrow.isError).toBe(false)
    expect(checkD2Narrow.text).toContain('2 shapes, 1 edge.')
    expect(checkD2Narrow.text).toContain('6 columns wide, within the 76')

    d2Behavior = 'ok-wide'
    const checkD2Wide = await handleCheckDiagramTool(ctx, { engine: 'd2', source: 'a -> b -> c -> d' })
    expect(checkD2Wide.isError).toBe(false)
    expect(checkD2Wide.text).toContain('Too wide: the text drawing is 90 columns wide')

    d2Behavior = 'enoent'
    const checkD2Missing = await handleCheckDiagramTool(ctx, { engine: 'd2', source: 'a -> b' })
    expect(checkD2Missing.isError).toBe(false)
    expect(checkD2Missing.text).toContain('not checked')
    expect(checkD2Missing.text).toContain('d2 is not on PATH')

    // Invalid input
    const badInput = await handleCheckDiagramTool(ctx, { engine: 'mermaid', source: 'graph TD' })
    expect(badInput.isError).toBe(true)

    // Verify state loadable without issue
    const loadedState = await loadConversationState(dataDir, 'conv-m3b')
    expect(loadedState.version).toBe(1)
  })
})
