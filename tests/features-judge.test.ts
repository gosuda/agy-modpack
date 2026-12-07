import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { NODE_HOST, nodeProcess, type RuntimeHost } from '../src/core/host'
import type { EnvSource } from '../src/core/key-variable'
import { emptyConversationState, saveConfigValue } from '../src/core/store'
import type { TranscriptEntry } from '../src/core/transcript'
import { flushTurnEndEdits, postToolEditScorecard, preToolEditScorecard } from '../src/features/edit-scorecard'
import { preToolPlanScorecard } from '../src/features/plan-scorecard'
import { prepareReview, submitReview } from '../src/features/priority-review'
import { createFeatureContext, type FeatureContext } from '../src/features/shared'
import { runStopGate } from '../src/features/stop-gate'

const tempDirs: string[] = []
const servers: Bun.Server[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-modpack-test-'))
  tempDirs.push(dir)
  return dir
}

function envFrom(record: Readonly<Record<string, string | undefined>>): EnvSource {
  return { get: (name: string) => record[name] }
}

type JudgeRequestBody = {
  readonly model: string
  readonly state: Readonly<Record<string, string>>
  readonly questions: Readonly<Record<string, { readonly type: 'noul' | 'score' }>>
}

function startJudgeServer(
  responder: (req: JudgeRequestBody, callIndex: number) => Response | Promise<Response>,
): Bun.Server {
  let count = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      count += 1
      const body = (await request.json()) as JudgeRequestBody
      return responder(body, count)
    },
  })
  servers.push(server)
  return server
}

function buildScoreAnswers(
  questions: JudgeRequestBody['questions'],
  defectProb: number,
  concernProb: number,
  cleanProb: number,
): Record<string, unknown> {
  const answers: Record<string, unknown> = {}
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === 'noul') {
      answers[id] = { type: 'noul', noul: id === 'has_placeholder' ? 0.0 : 0.9 }
    } else {
      answers[id] = {
        type: 'score',
        probabilities:
          id === 'correctness'
            ? { '0': defectProb, '1': concernProb, '2': cleanProb }
            : { '0': 0.02, '1': 0.08, '2': 0.9 },
      }
    }
  }
  return answers
}

async function gitCmd(cwd: string, args: readonly string[]): Promise<void> {
  const res = await nodeProcess.run(['git', '-C', cwd, ...args], { cwd })
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`)
  }
}

afterEach(async () => {
  while (servers.length > 0) {
    servers.pop()?.stop(true)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

describe('stop_gate', () => {
  test('respects continuationActive, terminationReason, missing key, and empty transcript', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'stop_gate', true)
    const ctx = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: envFrom({}) })

    expect(await runStopGate(ctx, { continuationActive: true, terminationReason: 'NO_TOOL_CALL' }, [])).toEqual({
      decision: 'settle',
    })
    expect(await runStopGate(ctx, { continuationActive: false, terminationReason: 'MAX_TURNS' }, [])).toEqual({
      decision: 'settle',
    })
    expect(await runStopGate(ctx, 'bad-payload', [])).toEqual({ decision: 'settle' })

    const noKey = await runStopGate(ctx, { continuationActive: false, terminationReason: 'NO_TOOL_CALL' }, [
      { stepIndex: 0, type: 'PLANNER_RESPONSE', role: 'assistant', text: 'Done', thinking: '', model: null, toolUses: [], truncatedFields: [] },
    ])
    expect(noKey?.decision).toBe('settle')
    expect(noKey?.toast).toContain('review skipped')

    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')
    const ctxWithKey = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      envSource: envFrom({ TYPESAFE_API_KEY: 'sk-ts' }),
    })
    const emptyTx = await runStopGate(ctxWithKey, { continuationActive: false, terminationReason: 'NO_TOOL_CALL' }, [])
    expect(emptyTx?.decision).toBe('settle')
    expect(emptyTx?.toast).toContain('held no text')
  })

  test('blocks when risk >= 0.9, settles below 0.9, and never blocks on HTTP errors', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'stop_gate', true)
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')

    let mode: 'block' | 'uncertain' | 'error500' | 'error401' = 'block'
    const server = startJudgeServer((body) => {
      if (mode === 'error500') return new Response('err', { status: 500 })
      if (mode === 'error401') return new Response('unauth', { status: 401 })
      const answers =
        mode === 'block'
          ? buildScoreAnswers(body.questions, 0.92, 0.05, 0.03)
          : buildScoreAnswers(body.questions, 0.75, 0.15, 0.1)
      return new Response(JSON.stringify({ model: 'jev-1.14.0', answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const env = envFrom({
      TYPESAFE_API_KEY: 'sk-ts',
      AGY_MODPACK_TEST_JUDGE: `http://127.0.0.1:${server.port}`,
    })
    const entries: TranscriptEntry[] = [
      { stepIndex: 0, type: 'PLANNER_RESPONSE', role: 'assistant', text: 'Implemented everything.', thinking: '', model: null, toolUses: [], truncatedFields: [] },
    ]
    const payload = { continuationActive: false, terminationReason: 'NO_TOOL_CALL' }

    const ctx1 = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: env })
    const resBlock = await runStopGate(ctx1, payload, entries)
    expect(resBlock?.decision).toBe('continue')
    if (resBlock?.decision === 'continue') {
      expect(resBlock.reason).toContain('Stop gate review ERROR @0.92')
    }

    mode = 'uncertain'
    const ctx2 = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: env })
    const resUncertain = await runStopGate(ctx2, payload, entries)
    expect(resUncertain?.decision).toBe('settle')
    expect(resUncertain?.toast).toContain('WARN @0.75')

    mode = 'error500'
    const ctx3 = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: env })
    const res500 = await runStopGate(ctx3, payload, entries)
    expect(res500?.decision).toBe('settle')

    mode = 'error401'
    let stopped: string | null = null
    const ctx4 = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      envSource: env,
      onStopCause: (c) => {
        stopped = c
      },
    })
    const res401 = await runStopGate(ctx4, payload, entries)
    expect(res401?.decision).toBe('settle')
    expect(stopped).toBe('judge request failed: HTTP 401')
  })
})

describe('edit_scorecard', () => {
  test('each-edit denies FAIL, allows exact retry via Overrides, queues WARN/PASS, and skips bookkeeping', async () => {
    const dir = await makeTempDir()
    const artifactDir = path.join(dir, 'artifacts')
    await fs.mkdir(artifactDir, { recursive: true })
    await saveConfigValue(dir, 'edit_scorecard', true)
    await saveConfigValue(dir, 'edit_scorecard_cadence', 'each-edit')
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')

    let verdictMode: 'fail' | 'warn' | 'pass' = 'fail'
    let judgeCalls = 0
    const server = startJudgeServer((body) => {
      judgeCalls += 1
      const answers =
        verdictMode === 'fail'
          ? buildScoreAnswers(body.questions, 0.85, 0.1, 0.05)
          : verdictMode === 'warn'
            ? buildScoreAnswers(body.questions, 0.45, 0.35, 0.2)
            : buildScoreAnswers(body.questions, 0.05, 0.05, 0.9)
      return new Response(JSON.stringify({ model: 'jev-1.14.0', answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const ctx = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      artifactDir,
      envSource: envFrom({
        TYPESAFE_API_KEY: 'sk-ts',
        AGY_MODPACK_TEST_JUDGE: `http://127.0.0.1:${server.port}`,
      }),
    })
    const state = emptyConversationState()
    state.lastUserInput = 'fix bug'

    // Bookkeeping path skipped
    expect(
      await preToolEditScorecard(
        ctx,
        { name: 'write_file', args: { Path: path.join(artifactDir, 'note.md'), Content: 'hi' } },
        state,
      ),
    ).toBeNull()
    expect(judgeCalls).toBe(0)

    const call = { name: 'write_file', args: { Path: 'src/app.ts', Content: 'export const x = 1\n' } }
    const denied = await preToolEditScorecard(ctx, call, state)
    expect(denied?.decision).toBe('deny')
    expect(denied?.reason).toContain('✗ ERROR @0.85')
    expect(state.editOverrides).toHaveLength(1)

    // Exact retry bypasses judge via Overrides
    const retry = await preToolEditScorecard(ctx, call, state)
    expect(retry).toBeNull()
    expect(judgeCalls).toBe(1)
    expect(state.editOverrides).toHaveLength(0)

    // WARN queues both systemMessage and userMarkdown
    verdictMode = 'warn'
    expect(
      await preToolEditScorecard(ctx, { name: 'write_file', args: { Path: 'src/warn.ts', Content: 'export const w = 1\n' } }, state),
    ).toBeNull()
    expect(state.pendingSteps).toHaveLength(1)
    expect(state.pendingSteps[0]?.systemMessage).toContain('! WARN @0.45')
    expect(state.pendingSteps[0]?.userMarkdown).toContain('! WARN @0.45')

    // PASS queues userMarkdown only (systemMessage === '')
    verdictMode = 'pass'
    expect(
      await preToolEditScorecard(ctx, { name: 'write_file', args: { Path: 'src/pass.ts', Content: 'export const p = 1\n' } }, state),
    ).toBeNull()
    expect(state.pendingSteps).toHaveLength(2)
    expect(state.pendingSteps[1]?.systemMessage).toBe('')
    expect(state.pendingSteps[1]?.userMarkdown).toContain('✓ PASS')
  })

  test('each-edit allows edit with late notice when HOLD_MS expires', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'edit_scorecard', true)
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')

    const slowHost: RuntimeHost = {
      ...NODE_HOST,
      http: {
        fetch: async () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({ status: 200, ok: true, headers: {}, text: '{}' })
            }, 200)
          }),
      },
      clock: {
        now: async () => 1000,
        sleep: async () => undefined, // immediately wins race -> HOLD_MS timeout path
      },
    }

    const ctx = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      host: slowHost,
      envSource: envFrom({ TYPESAFE_API_KEY: 'sk-ts' }),
    })
    const state = emptyConversationState()
    const decision = await preToolEditScorecard(
      ctx,
      { name: 'write_file', args: { Path: 'src/slow.ts', Content: 'export const s = 1\n' } },
      state,
    )
    expect(decision).toBeNull()
    expect(state.pendingSteps).toHaveLength(1)
    expect(state.pendingSteps[0]?.userMarkdown).toContain('(arrived late)')
    expect(state.pendingSteps[0]?.userMarkdown).toContain('timed out after 8s')
  })

  test('turn-end cadence accumulates edits and flushes FAIL/WARN in flushTurnEndEdits', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'edit_scorecard', true)
    await saveConfigValue(dir, 'edit_scorecard_cadence', 'turn-end')
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')

    const server = startJudgeServer((body) => {
      const isBad = body.state['file'] === 'bad.ts'
      const answers = isBad
        ? buildScoreAnswers(body.questions, 0.88, 0.08, 0.04)
        : buildScoreAnswers(body.questions, 0.4, 0.3, 0.3)
      return new Response(JSON.stringify({ model: 'jev-1.14.0', answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    await fs.writeFile(path.join(dir, 'bad.ts'), 'export const bad = true\n', { encoding: 'utf8' })
    await fs.writeFile(path.join(dir, 'ok.ts'), 'export const ok = true\n', { encoding: 'utf8' })

    const ctx = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      envSource: envFrom({
        TYPESAFE_API_KEY: 'sk-ts',
        AGY_MODPACK_TEST_JUDGE: `http://127.0.0.1:${server.port}`,
      }),
    })
    const state = emptyConversationState()

    await postToolEditScorecard(ctx, { name: 'write_file', args: { Path: 'bad.ts', Content: 'export const bad = true\n' } }, state)
    await postToolEditScorecard(ctx, { name: 'write_file', args: { Path: 'ok.ts', Content: 'export const ok = true\n' } }, state)
    expect(state.editTurnChanges).toHaveLength(2)

    const flushed = await flushTurnEndEdits(ctx, state)
    expect(state.editTurnChanges).toEqual([])
    expect(flushed.blockedReasons).toHaveLength(1)
    expect(flushed.blockedReasons[0]).toContain('[bad.ts]')
    expect(flushed.advisorySteps).toHaveLength(1)
    expect(flushed.advisorySteps[0]?.userMarkdown).toContain('[ok.ts]')
  })
})

describe('plan_scorecard', () => {
  test('evaluates inline plan and file plan, denies FAIL once with Overrides retry, advises on WARN', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'plan_scorecard', true)
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')

    let failMode = true
    let calls = 0
    const server = startJudgeServer((body) => {
      calls += 1
      const answers = failMode
        ? buildScoreAnswers(body.questions, 0.82, 0.1, 0.08)
        : buildScoreAnswers(body.questions, 0.42, 0.38, 0.2)
      return new Response(JSON.stringify({ model: 'jev-1.14.0', answers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const ctx = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      envSource: envFrom({
        TYPESAFE_API_KEY: 'sk-ts',
        AGY_MODPACK_TEST_JUDGE: `http://127.0.0.1:${server.port}`,
      }),
    })
    const state = emptyConversationState()

    const inlineCall = { name: 'exit_plan_mode', args: { plan: '1. Edit a.ts\n2. Run test' } }
    const denied = await preToolPlanScorecard(ctx, inlineCall, state)
    expect(denied?.decision).toBe('deny')
    expect(denied?.reason).toContain('Plan scorecard ✗ ERROR @0.82')

    const retried = await preToolPlanScorecard(ctx, inlineCall, state)
    expect(retried).toBeNull()
    expect(calls).toBe(1)

    failMode = false
    const planPath = path.join(dir, 'plan.md')
    await fs.writeFile(planPath, '1. Refactor safely\n2. Verify', { encoding: 'utf8' })
    const fileRes = await preToolPlanScorecard(ctx, { name: 'ExitPlanMode', args: { filePath: 'plan.md' } }, state)
    expect(fileRes).toBeNull()
    expect(state.pendingSteps).toHaveLength(1)
    expect(state.pendingSteps[0]?.systemMessage).toContain('! WARN @0.42')
  })
})

describe('priority_review', () => {
  test('prepareReview and submitReview enforce scope, hunks, priorities, and merge shares in temp git repo', async () => {
    const dataDir = await makeTempDir()
    const repoDir = await makeTempDir()

    await gitCmd(repoDir, ['init', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'a.ts'), 'export const a = 1\nexport const b = 2\n', { encoding: 'utf8' })
    await fs.writeFile(path.join(repoDir, 'b.ts'), 'export const c = 3\n', { encoding: 'utf8' })
    await fs.writeFile(path.join(repoDir, 'yarn.lock'), 'lock v1\n', { encoding: 'utf8' })
    await gitCmd(repoDir, ['add', '.'])
    await gitCmd(repoDir, ['-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'])

    await saveConfigValue(dataDir, 'priority_review', true)
    await saveConfigValue(dataDir, 'priority_review_min_priority', 'P2')
    await saveConfigValue(dataDir, 'priority_review_max_reviewers', 2)

    const ctx: FeatureContext = await createFeatureContext({
      dataDir,
      workspaceRoot: repoDir,
      envSource: envFrom({}),
    })

    // Flag injection refused
    const badBase = await prepareReview(ctx, { base: '--stat' })
    expect(badBase.isError).toBe(true)

    // Empty diff returns nothing to review
    const emptyRes = await prepareReview(ctx, {})
    expect(emptyRes.isError).toBe(false)
    expect(emptyRes.text).toContain('Nothing to review')

    // Excluded-only diff + untracked file
    await fs.writeFile(path.join(repoDir, 'yarn.lock'), 'lock v2\n', { encoding: 'utf8' })
    await fs.writeFile(path.join(repoDir, 'untracked.ts'), 'export const u = 1\n', { encoding: 'utf8' })
    const excludedRes = await prepareReview(ctx, {})
    expect(excludedRes.isError).toBe(false)
    expect(excludedRes.text).toContain('Every changed file is excluded')
    expect(excludedRes.text).toContain('1 untracked file')

    // Real changes on a.ts, b.ts, c.ts (>2 files and >=100 lines to get 2 shares)
    const manyLinesA = Array.from({ length: 60 }, (_, i) => `export const a${i} = ${i}`).join('\n') + '\n'
    const manyLinesB = Array.from({ length: 60 }, (_, i) => `export const b${i} = ${i}`).join('\n') + '\n'
    await fs.writeFile(path.join(repoDir, 'a.ts'), manyLinesA, { encoding: 'utf8' })
    await fs.writeFile(path.join(repoDir, 'b.ts'), manyLinesB, { encoding: 'utf8' })
    await fs.writeFile(path.join(repoDir, 'c.ts'), 'export const d = 4\n', { encoding: 'utf8' })
    await gitCmd(repoDir, ['add', '-N', 'c.ts'])

    const prep = await prepareReview(ctx, {})
    expect(prep.isError).toBe(false)
    const prepJson = JSON.parse(prep.text) as {
      runId: string
      shareCount: number
      shares: { shareIndex: number; files: string[]; prompt: string }[]
    }
    expect(prepJson.shareCount).toBe(2)
    expect(prepJson.shares).toHaveLength(2)

    const share0 = prepJson.shares[0]
    const share1 = prepJson.shares[1]
    expect(share0).toBeDefined()
    expect(share1).toBeDefined()
    if (share0 === undefined || share1 === undefined) return

    // Out-of-bounds shareIndex refused
    const badIdx = await submitReview(ctx, {
      runId: prepJson.runId,
      shareIndex: 9,
      overall_correctness: 'correct',
      explanation: 'ok',
      confidence: 0.9,
      findings: [],
    })
    expect(badIdx.isError).toBe(true)

    // Cross-share file ownership refused
    const wrongFile = await submitReview(ctx, {
      runId: prepJson.runId,
      shareIndex: 0,
      overall_correctness: 'incorrect',
      explanation: 'bug in other share',
      confidence: 0.8,
      findings: [
        {
          title: 'Wrong file',
          body: 'Not in my share',
          priority: 'P1',
          confidence: 0.9,
          file_path: share1.files[0] ?? 'c.ts',
          line_start: 1,
          line_end: 1,
        },
      ],
    })
    expect(wrongFile.isError).toBe(true)
    expect(wrongFile.text).toContain('not a changed file of this share')

    // >10 line span refused
    const tooLong = await submitReview(ctx, {
      runId: prepJson.runId,
      shareIndex: 0,
      overall_correctness: 'incorrect',
      explanation: 'span too wide',
      confidence: 0.8,
      findings: [
        {
          title: 'Wide span',
          body: 'More than 10 lines',
          priority: 'P1',
          confidence: 0.9,
          file_path: share0.files[0] ?? 'a.ts',
          line_start: 1,
          line_end: 12,
        },
      ],
    })
    expect(tooLong.isError).toBe(true)

    // <= 10 lines in right file shard, but not overlapping any changed hunk
    const offHunk = await submitReview(ctx, {
      runId: prepJson.runId,
      shareIndex: 0,
      overall_correctness: 'incorrect',
      explanation: 'outside hunk',
      confidence: 0.8,
      findings: [
        {
          title: 'Off-hunk line range',
          body: 'Lines do not overlap any hunk.',
          priority: 'P1',
          confidence: 0.9,
          file_path: share0.files[0] ?? 'a.ts',
          line_start: 500,
          line_end: 502,
        },
      ],
    })
    expect(offHunk.isError).toBe(true)
    expect(offHunk.text).toContain('touch none of its changed hunks')

    // Valid share 0 submission (P1 + P3; P3 should be dropped due to minPriority=P2)
    const sub0 = await submitReview(ctx, {
      runId: prepJson.runId,
      shareIndex: 0,
      overall_correctness: 'incorrect',
      explanation: 'Found P1 bug and P3 nit.',
      confidence: 0.85,
      findings: [
        {
          title: 'Real P1 bug',
          body: 'Breaks contract.',
          priority: 'P1',
          confidence: 0.9,
          file_path: share0.files[0] ?? 'a.ts',
          line_start: 1,
          line_end: 3,
        },
        {
          title: 'Minor P3 nit',
          body: 'Formatting nit.',
          priority: 'P3',
          confidence: 0.6,
          file_path: share0.files[0] ?? 'a.ts',
          line_start: 4,
          line_end: 5,
        },
      ],
    })
    expect(sub0.isError).toBe(false)
    expect(sub0.text).toContain('1/2 shares received')

    // Valid share 1 submission triggers aggregated final report
    const sub1 = await submitReview(ctx, {
      runId: prepJson.runId,
      shareIndex: 1,
      overall_correctness: 'correct',
      explanation: 'Looks good.',
      confidence: 0.95,
      findings: [],
    })
    expect(sub1.isError).toBe(false)
    expect(sub1.text).toContain('Verdict: incorrect, confidence 0.85.')
    expect(sub1.text).toContain('P0 0 · P1 1 · P2 0 (1 below P2 not listed)')
    expect(sub1.text).toContain('[P1] Real P1 bug')
    expect(sub1.text).not.toContain('Minor P3 nit')

    // Also verify `base` ref merge-base mode
    await gitCmd(repoDir, ['checkout', '-b', 'feat'])
    await gitCmd(repoDir, ['add', 'a.ts', 'b.ts', 'c.ts'])
    await gitCmd(repoDir, ['-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-m', 'feat'])
    const basePrep = await prepareReview(ctx, { base: 'main' })
    expect(basePrep.isError).toBe(false)
    expect(basePrep.text).toContain('main...working-tree')
  })
})
