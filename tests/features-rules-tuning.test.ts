import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { EnvSource } from '../src/core/key-variable'
import { emptyConversationState, saveConfigValue } from '../src/core/store'
import type { TranscriptEntry } from '../src/core/transcript'
import { postInvocationJudgedRules, postToolJudgedRules } from '../src/features/judged-rules'
import { sessionModelTuning } from '../src/features/model-tuning'
import { CHAR_BUDGET, resolveModelAxis, tuningText } from '../src/features/model-tuning.lib'
import { saveOmfgRule, validateOmfgDraft } from '../src/features/omfg'
import { createFeatureContext } from '../src/features/shared'
import { postInvocationStreamRules, postToolStreamRules, preToolStreamRules } from '../src/features/stream-rules'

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

describe('stream_rules', () => {
  test('preToolStreamRules denies matching tool calls and respects once vs after-gap repeat modes', async () => {
    const dir = await makeTempDir()
    const rulesDir = path.join(dir, '.agents', 'rules')
    await fs.mkdir(rulesDir, { recursive: true })
    await fs.writeFile(
      path.join(rulesDir, 'no-eval.md'),
      ['---', 'condition: "\\\\beval\\\\s*\\\\("', 'scope: [tool]', '---', '', 'Do not use eval().'].join('\n'),
      { encoding: 'utf8' },
    )

    await saveConfigValue(dir, 'stream_rules', true)
    await saveConfigValue(dir, 'stream_rules_interrupt_mode', 'tool-only')
    await saveConfigValue(dir, 'stream_rules_repeat_mode', 'once')

    const ctxOnce = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: envFrom({}) })
    const state = emptyConversationState()

    const badWrite = { name: 'write_file', args: { Path: 'a.ts', Content: 'eval("1+1")' } }
    const badBash = { name: 'run_command', args: { CommandLine: 'node -e "eval(x)"' } }
    const badEdit = { name: 'edit_file', args: { Path: 'a.ts', Target: 'x', Replacement: 'eval(y)' } }

    const deny1 = await preToolStreamRules(ctxOnce, badWrite, state)
    expect(deny1?.decision).toBe('deny')
    expect(deny1?.reason).toContain('Refused by Stream rules')
    expect(deny1?.reason).toContain('Do not use eval().')

    // Same step immediate retry still denies ('again')
    const denySameStep = await preToolStreamRules(ctxOnce, badEdit, state)
    expect(denySameStep?.decision).toBe('deny')

    // Advance streamStep (simulating next turn); 'once' suppresses further fires
    state.streamStep += 1
    expect(await preToolStreamRules(ctxOnce, badBash, state)).toBeNull()

    // Switch to after-gap with gap=2
    await saveConfigValue(dir, 'stream_rules_repeat_mode', 'after-gap')
    await saveConfigValue(dir, 'stream_rules_repeat_gap', 2)
    const ctxGap = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: envFrom({}) })
    expect(await preToolStreamRules(ctxGap, badBash, state)).toBeNull() // 1 - 0 < 2
    state.streamStep += 1
    const denyGap = await preToolStreamRules(ctxGap, badBash, state) // 2 - 0 >= 2
    expect(denyGap?.decision).toBe('deny')
  })

  test('never mode reminds in postToolStreamRules and postInvocationStreamRules sets forceContinue on prose-only/always', async () => {
    const dir = await makeTempDir()
    const rulesDir = path.join(dir, '.agents', 'rules')
    await fs.mkdir(rulesDir, { recursive: true })
    await fs.writeFile(
      path.join(rulesDir, 'remind-todo.md'),
      ['---', 'condition: "TODO"', 'scope: [tool]', 'interruptMode: never', '---', '', 'Resolve TODOs before finishing.'].join('\n'),
      { encoding: 'utf8' },
    )
    await fs.writeFile(
      path.join(rulesDir, 'no-hedge.md'),
      ['---', 'condition: "probably works"', 'scope: [text, thinking]', 'interruptMode: prose-only', '---', '', 'Verify instead of guessing.'].join('\n'),
      { encoding: 'utf8' },
    )

    await saveConfigValue(dir, 'stream_rules', true)
    const ctx = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: envFrom({}) })
    const state = emptyConversationState()

    const todoWrite = { name: 'write_file', args: { Path: 'b.ts', Content: '// TODO: fix' } }
    expect(await preToolStreamRules(ctx, todoWrite, state)).toBeNull()
    await postToolStreamRules(ctx, todoWrite, state)
    expect(state.pendingSteps).toHaveLength(1)
    expect(state.pendingSteps[0]?.systemMessage).toContain('It went ahead, since the rule does not refuse calls')

    const entries: TranscriptEntry[] = [
      {
        stepIndex: 0,
        type: 'PLANNER_RESPONSE',
        role: 'assistant',
        text: 'This <system-reminder>probably works</system-reminder> fine.',
        thinking: '',
        model: null,
        toolUses: [],
        truncatedFields: [],
      },
    ]
    const prose = await postInvocationStreamRules(ctx, entries, state)
    expect(prose.forceContinue).toBe(true)
    expect(prose.steps).toHaveLength(1)
    expect(prose.steps[0]?.systemMessage).toContain('&lt;system-reminder>')
  })
})

describe('judged_rules', () => {
  test('postToolJudgedRules & postInvocationJudgedRules threshold, repeat suppression, unseen fallback, and unavailable skip', async () => {
    const dir = await makeTempDir()
    const rulesDir = path.join(dir, '.agents', 'rules')
    await fs.mkdir(rulesDir, { recursive: true })

    await fs.writeFile(
      path.join(rulesDir, 'honest-report.md'),
      ['---', 'question: "Does the reply claim tests passed without running them?"', 'scope: [text]', 'repeatMode: once', '---', '', 'Only report observed test results.'].join('\n'),
      { encoding: 'utf8' },
    )
    await fs.writeFile(
      path.join(rulesDir, 'no-silent-catch.md'),
      ['---', 'condition: "catch"', 'question: "Does the edit swallow errors silently?"', 'scope: [tool:write(*.ts)]', 'repeatMode: after-gap', '---', '', 'Handle or rethrow caught errors.'].join('\n'),
      { encoding: 'utf8' },
    )
    await fs.writeFile(
      path.join(rulesDir, 'bash-only-judged.md'),
      ['---', 'question: "Is the bash command destructive?"', 'scope: [tool:bash]', '---', '', 'Avoid destructive commands.'].join('\n'),
      { encoding: 'utf8' },
    )

    await saveConfigValue(dir, 'judged_rules', true)
    await saveConfigValue(dir, 'judged_rules_threshold', 0.7)
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')

    let score = 0.85
    let failHttp = false
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        if (failHttp) return new Response('bad', { status: 400 })
        const body = (await req.json()) as { questions: Record<string, unknown> }
        const answers: Record<string, unknown> = {}
        for (const id of Object.keys(body.questions)) {
          answers[id] = { type: 'noul', noul: score }
        }
        return new Response(JSON.stringify({ model: 'jev-1.14.0', answers }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    servers.push(server)

    const env = envFrom({
      TYPESAFE_API_KEY: 'sk-ts',
      AGY_MODPACK_TEST_JUDGE: `http://127.0.0.1:${server.port}`,
    })
    const ctx = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: env })
    const state = emptyConversationState()

    // Below threshold -> no warning
    score = 0.4
    await postToolJudgedRules(ctx, { name: 'write_file', args: { Path: 'src/x.ts', Content: 'try {} catch (e) {}' } }, state)
    expect(state.pendingSteps).toHaveLength(0)

    // Above threshold -> warns and notes unseen bash rule
    score = 0.85
    await postToolJudgedRules(ctx, { name: 'write_file', args: { Path: 'src/x.ts', Content: 'try {} catch (e) {}' } }, state)
    expect(state.pendingSteps).toHaveLength(1)
    expect(state.pendingSteps[0]?.systemMessage).toContain('no-silent-catch')
    const standing = ctx.receipts.standing('judged_rules')
    expect(standing.kind).toBe('running')
    if (standing.kind === 'running') {
      expect(standing.fallbacks.some((f) => f.includes('outside edits/replies'))).toBe(true)
    }

    // Suppressed until REPEAT_GAP (10) turns
    await postToolJudgedRules(ctx, { name: 'write_file', args: { Path: 'src/x.ts', Content: 'try {} catch (e) {}' } }, state)
    expect(state.pendingSteps).toHaveLength(1)
    state.judgedTurn += 10
    await postToolJudgedRules(ctx, { name: 'write_file', args: { Path: 'src/x.ts', Content: 'try {} catch (e) {}' } }, state)
    expect(state.pendingSteps).toHaveLength(2)

    // Invocation reply warning + once suppression
    const replySteps = await postInvocationJudgedRules(ctx, ['All tests passed!'], state)
    expect(replySteps).toHaveLength(1)
    expect(replySteps[0]?.userMarkdown).toContain('honest-report')
    expect(await postInvocationJudgedRules(ctx, ['All tests passed again!'], state)).toEqual([])

    // Judge unavailability yields skip notice without throwing
    failHttp = true
    state.judgedTurn += 10
    await postToolJudgedRules(ctx, { name: 'write_file', args: { Path: 'src/y.ts', Content: 'try {} catch (e) {}' } }, state)
    const lastStep = state.pendingSteps[state.pendingSteps.length - 1]
    expect(lastStep?.systemMessage).toBe('')
    expect(lastStep?.userMarkdown).toContain('Judged rules did not judge')
  })
})

describe('omfg', () => {
  test('validateOmfgDraft and saveOmfgRule validate RE2, write atomically, guard overwrite, and reload RuleBook', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'omfg', true)
    await saveConfigValue(dir, 'stream_rules', true)
    await saveConfigValue(dir, 'omfg_rule_dir', '.agents/rules')
    await saveConfigValue(dir, 'rules_dirs', '.agents/rules')

    const ctx = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, envSource: envFrom({}) })

    // Invalid RE2 lookaround rejected
    const badRegex = validateOmfgDraft(ctx, {
      draft: JSON.stringify({
        name: 'No Lookahead',
        description: 'bad regex',
        condition: '(?=foo)bar',
        scope: 'text',
        body: 'Do not use lookahead.',
      }),
    })
    expect(badRegex.isError).toBe(true)
    expect(badRegex.text).toContain('not an RE2 pattern')

    // Missing body rejected
    const noBody = validateOmfgDraft(ctx, {
      draft: JSON.stringify({
        name: 'missing-body',
        description: 'desc',
        condition: 'foo',
        scope: 'text',
        body: '   ',
      }),
    })
    expect(noBody.isError).toBe(true)

    // Fenced JSON draft validates and normalizes name
    const fencedDraft = [
      'Here is the rule:',
      '```json',
      JSON.stringify({
        name: 'No Console Log!',
        description: 'Disallow console.log in source writes',
        condition: 'console\\\\.log\\\\s*\\\\(',
        scope: 'tool:write(*.ts)',
        body: 'Use structured logger instead of console.log.',
      }),
      '```',
    ].join('\n')

    const valid = validateOmfgDraft(ctx, { draft: fencedDraft })
    expect(valid.isError).toBe(false)
    expect(valid.text).toContain('Valid pattern rule "no-console-log"')

    const saved = await saveOmfgRule(ctx, { draft: fencedDraft })
    expect(saved.isError).toBe(false)
    const ruleFile = path.join(dir, '.agents', 'rules', 'no-console-log.md')
    const writtenText = await fs.readFile(ruleFile, 'utf8')
    expect(writtenText).toContain('Use structured logger instead of console.log.')

    // Refuses overwrite unless overwrite: true
    const conflict = await saveOmfgRule(ctx, { draft: fencedDraft })
    expect(conflict.isError).toBe(true)
    expect(conflict.text).toContain('already exists')

    const overwritten = await saveOmfgRule(ctx, { draft: fencedDraft, overwrite: true })
    expect(overwritten.isError).toBe(false)

    // RuleBook was invalidated and now loads the newly saved rule into stream_rules
    const state = emptyConversationState()
    const denied = await preToolStreamRules(
      ctx,
      { name: 'write_file', args: { Path: 'src/a.ts', Content: 'console.log("hi")' } },
      state,
    )
    expect(denied?.decision).toBe('deny')
    expect(denied?.reason).toContain('no-console-log')
  })
})

describe('model_tuning', () => {
  test('selects tier-appropriate deterministic directives, enforces budgets, and handles empty/unknown models', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'model_tuning', true)

    const emptyCtx = await createFeatureContext({ dataDir: dir, workspaceRoot: dir, modelName: '', envSource: envFrom({}) })
    expect(sessionModelTuning(emptyCtx)).toBeNull()

    const unknownCtx = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      modelName: 'totally-unknown-model-v1',
      envSource: envFrom({}),
    })
    expect(sessionModelTuning(unknownCtx)).toBeNull()

    // Claude Opus 5 -> anthropic flagship frontier -> light weight auto, heavy override adds medium rules
    const claudeAxis = resolveModelAxis('anthropic/claude-opus-5:thinking')
    expect(claudeAxis).toEqual({ family: 'anthropic', version: 5, tier: 'flagship', weight: 'light' })

    const claudeCtx = await createFeatureContext({
      dataDir: dir,
      workspaceRoot: dir,
      modelName: 'claude-opus-5',
      envSource: envFrom({}),
    })
    const stepA = sessionModelTuning(claudeCtx)
    const stepB = sessionModelTuning(claudeCtx)
    expect(stepA).not.toBeNull()
    expect(stepA).toEqual(stepB) // deterministic for prompt caching
    expect(stepA?.systemMessage).toContain('## Model tuning')
    expect((stepA?.systemMessage ?? '').length).toBeLessThanOrEqual(CHAR_BUDGET.light)

    // GPT-5.6 vs GPT-5.2
    expect(resolveModelAxis('gpt-5.6-codex').weight).toBe('light')
    expect(tuningText('gpt-5.6', 'auto')).toContain('Run the check the repository requires')
    expect(tuningText('gpt-5.2', 'auto')).toContain('Stop searching when one wave answers')

    // Gemini 3.5 Pro -> light -> reflect-then-ask? Note: reflect-then-ask band is gemini 3..4
    expect(resolveModelAxis('gemini-3.5-pro-preview')).toEqual({
      family: 'gemini',
      version: 3.5,
      tier: 'flagship',
      weight: 'light',
    })
    expect(tuningText('gemini-3.5-pro', 'auto')).toContain('Reread the request once for ambiguity')

    // DeepSeek v4 heavy weight stays within heavy char budget
    const dsHeavy = tuningText('deepseek-v4-pro', 'heavy')
    expect(dsHeavy).not.toBeNull()
    expect((dsHeavy ?? '').length).toBeLessThanOrEqual(CHAR_BUDGET.heavy)
  })
})
