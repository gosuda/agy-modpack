import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CONFIG_KEYS,
  isAllOff,
  isConfigKey,
  isSecretKey,
  JUDGE_ORIGINS,
  KEY_VARIABLES,
  OPTION_META,
  parse,
  refusal,
  secret,
  Secret,
} from '../src/core/config'
import { FEATURES, GROUPS, SECRET_KEYS } from '../src/core/features'
import { nodeHttp } from '../src/core/host'
import {
  EnvKeys,
  howToSet,
  KEY_VARIABLE_LABEL,
  KeyVariable,
  readEnvKeys,
  readKeyVariable,
  type EnvSource,
} from '../src/core/key-variable'
import { oneLine, Receipts } from '../src/core/receipts'
import {
  buildEnvKeys,
  coerceConfigValue,
  executeConfigAction,
  formatStatus,
  runProbe,
  type StatusHost,
} from '../src/core/status'
import {
  emptyConversationState,
  loadConversationState,
  loadParsedConfig,
  loadRawConfig,
  resetConfig,
  resolveDataDir,
  saveConfigValue,
  updateConversationState,
  VersionedFileStore,
} from '../src/core/store'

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

describe('features & config metadata', () => {
  test('14 features default to false and match OPTION_META / CONFIG_KEYS / SECRET_KEYS', () => {
    expect(FEATURES).toHaveLength(14)
    expect(CONFIG_KEYS).toHaveLength(52)
    expect(OPTION_META).toHaveLength(52)
    expect(SECRET_KEYS).toHaveLength(6)

    const parsed = parse({})
    expect(parsed.issues).toEqual([])
    expect(isAllOff(parsed.config)).toBe(true)
    expect(parsed.approvedKeyVariables).toEqual([])

    for (const feature of FEATURES) {
      expect(parsed.config[feature.id].enabled).toBe(false)
      const meta = OPTION_META.find((item) => item.key === feature.id)
      expect(meta?.type).toBe('boolean')
      expect(meta?.default).toBe(false)
    }

    expect(OPTION_META.map((item) => item.key)).toEqual([...CONFIG_KEYS])
    const seenGroups = new Set<string>()
    const expectedOrder: string[] = []
    for (const feature of FEATURES) {
      expectedOrder.push(feature.id, ...feature.settings)
      for (const group of feature.groups) {
        if (seenGroups.has(group)) continue
        seenGroups.add(group)
        expectedOrder.push(...GROUPS[group].settings)
      }
    }
    expect([...CONFIG_KEYS]).toEqual(expectedOrder)

    for (const key of SECRET_KEYS) {
      expect(isSecretKey(key)).toBe(true)
      expect(isConfigKey(key)).toBe(false)
      expect(KEY_VARIABLES[key]).toBeDefined()
    }
  })

  test('Secret masks string representations and reveals underlying value', () => {
    const s = new Secret('sk-test-value-12345')
    expect(s.reveal()).toBe('sk-test-value-12345')
    expect(s.toString()).toBe('[secret]')
    expect(s.toJSON()).toBe('[secret]')
    expect(String(s)).toBe('[secret]')
    expect(JSON.stringify({ key: s })).toBe('{"key":"[secret]"}')

    expect(secret('')).toEqual({ ok: true, value: null })
    expect(secret('   ')).toEqual({ ok: true, value: null })
    const bad = secret('bad key with space')
    expect(bad.ok).toBe(false)
  })
})

describe('parse() validation and fallbacks', () => {
  test('validates types, ranges, judge_base_url, judge_key_variable, key_variables, and diagram_check dependency', () => {
    const invalid = parse({
      stop_gate: 'yes',
      priority_review_max_reviewers: 17,
      stream_rules_repeat_gap: 0,
      judged_rules_threshold: 0,
      loop_guard_limit: 1.5,
      diagrams_d2_theme: -1,
      judge_backend: 'anthropic',
      judge_base_url: 'http://api.typesafe.ai',
      judge_key_variable: '1INVALID',
      key_variables: 'TYPESAFE_API_KEY, UNKNOWN_VAR',
      model_tuning_weight: 'ultra',
    })
    expect(invalid.issues.length).toBeGreaterThanOrEqual(11)
    expect(invalid.config.stop_gate.enabled).toBe(false)
    expect(invalid.approvedKeyVariables).toEqual([])
    expect(isAllOff(invalid.config)).toBe(true)

    const badOrigins = [
      'http://example.com',
      'https://example.com/v1',
      'https://example.com:8443',
      'https://example.com?x=1',
      'https://example.com#frag',
      'https://user:pass@example.com',
      'https://a..b.com',
      'https://ex ample.com',
      'https://exämple.com',
    ]
    for (const url of badOrigins) {
      const res = parse({ judge_base_url: url })
      expect(res.issues.some((issue) => issue.key === 'judge_base_url')).toBe(true)
    }

    const goodOrigin = parse({ stop_gate: true, judge_base_url: 'HTTPS://Judge.Example.COM.' })
    expect(goodOrigin.issues).toEqual([])
    expect(goodOrigin.config.stop_gate.enabled).toBe(true)
    if (goodOrigin.config.stop_gate.enabled) {
      expect(goodOrigin.config.stop_gate.judge.origin).toBe('https://judge.example.com')
    }

    const defaultOrigin = parse({ stop_gate: true, judge_backend: 'openrouter' })
    if (defaultOrigin.config.stop_gate.enabled) {
      expect(defaultOrigin.config.stop_gate.judge.origin).toBe(JUDGE_ORIGINS.openrouter)
    }

    const depOff = parse({ diagram_check: true, diagrams: false })
    expect(depOff.issues).toEqual([])
    expect(depOff.config.diagram_check.enabled).toBe(false)

    const depOn = parse({ diagram_check: true, diagrams: true })
    expect(depOn.issues).toEqual([])
    expect(depOn.config.diagram_check.enabled).toBe(true)
  })

  test('validates configPath traversal, Windows paths, control chars, ~user, and list caps', () => {
    const badPaths = [
      '../outside',
      'a/../../outside',
      '~/../outside',
      '/../../etc',
      'C:\\rules',
      'dir\\sub',
      'bad\npath',
      '~other/rules',
    ]
    for (const bad of badPaths) {
      const res = parse({ rules_dirs: bad, omfg_rule_dir: bad })
      expect(res.issues.some((issue) => issue.key === 'rules_dirs')).toBe(true)
      expect(res.issues.some((issue) => issue.key === 'omfg_rule_dir')).toBe(true)
    }

    const relExempt = parse({ diagrams_mermaid_exempt_paths: 'docs/diagrams' })
    expect(relExempt.issues.some((issue) => issue.key === 'diagrams_mermaid_exempt_paths')).toBe(true)

    const emptyOmfg = parse({ omfg_rule_dir: '   ' })
    expect(emptyOmfg.issues.some((issue) => issue.key === 'omfg_rule_dir')).toBe(true)

    const tooMany = Array.from({ length: 33 }, (_, i) => `dir${i}`).join(',')
    const capRes = parse({ rules_dirs: tooMany })
    expect(capRes.issues.some((issue) => issue.key === 'rules_dirs')).toBe(true)

    const okPaths = parse({
      stream_rules: true,
      rules_dirs: ' .agents/./rules , ~/my-rules , /opt/rules ',
      diagrams: true,
      diagrams_mermaid_exempt_paths: '~/notes/mermaid.md, /tmp/exempt',
    })
    expect(okPaths.issues).toEqual([])
    if (okPaths.config.stream_rules.enabled) {
      expect(okPaths.config.stream_rules.ruleDirs).toEqual([
        { root: 'project', path: '.agents/rules' },
        { root: 'home', path: 'my-rules' },
        { root: 'absolute', path: 'opt/rules' },
      ])
    }
    if (okPaths.config.diagrams.enabled) {
      expect(okPaths.config.diagrams.mermaidExemptPaths).toEqual([
        { root: 'home', path: 'notes/mermaid.md' },
        { root: 'absolute', path: 'tmp/exempt' },
      ])
    }
  })

  test('refusal() enforces secret keys, unknown keys, dependency rules, and valid overrides', () => {
    for (const key of SECRET_KEYS) {
      const msg = refusal({}, key, 'sk-12345')
      expect(msg).toBeDefined()
      expect(msg).toContain(KEY_VARIABLES[key])
      expect(msg).toContain('key_variables')
    }

    expect(refusal({}, 'does_not_exist', true)).toContain('unknown config key')
    expect(refusal({}, 'diagram_check', true)).toBe('needs Diagrams on')
    expect(refusal({ diagrams: true }, 'diagram_check', true)).toBeUndefined()
    expect(refusal({}, 'loop_guard_limit', 0)).toBeDefined()
    expect(refusal({}, 'loop_guard_limit', 5)).toBeUndefined()
    expect(refusal({}, 'key_variables', 'TYPESAFE_API_KEY, OPENROUTER_API_KEY, TYPESAFE_API_KEY')).toBeUndefined()
  })
})

describe('EnvKeys & readKeyVariable', () => {
  test('reads only approved env vars and judge_key_variable, caching first resolution', () => {
    const record: Record<string, string | undefined> = {
      TYPESAFE_API_KEY: '  sk-approved-typesafe  ',
      OPENROUTER_API_KEY: 'sk-unapproved-should-not-read',
      CUSTOM_JUDGE_VAR: 'sk-custom-judge',
      WHITESPACE_VAR: '   \t  ',
      INVALID_VAR: 'has spaces inside',
    }
    const envSource = envFrom(record)

    const envKeys = new EnvKeys(['typesafe_key', 'deepseek_key'], 'CUSTOM_JUDGE_VAR')
    readEnvKeys(envSource, envKeys)

    expect(envKeys.key('typesafe_key')?.reveal()).toBe('sk-approved-typesafe')
    expect(envKeys.key('openrouter_key')).toBeNull()
    expect(envKeys.variable('openrouter_key')).toBeNull()
    expect(envKeys.key('deepseek_key')).toBeNull()
    expect(envKeys.variable('deepseek_key')?.read).toEqual({ kind: 'unset' })
    expect(envKeys.judge.key?.reveal()).toBe('sk-custom-judge')
    expect(envKeys.all.map((item) => item.label)).toContain(KEY_VARIABLE_LABEL)
    expect(howToSet(envKeys, 'openrouter_key')).toContain('approve it in key_variables')
    expect(howToSet(envKeys, 'typesafe_key')).toContain('in your environment')

    const unnamed = new KeyVariable(null)
    expect(readKeyVariable(envSource, unnamed)).toEqual({ kind: 'unnamed' })

    const wsVar = new KeyVariable('WHITESPACE_VAR')
    expect(readKeyVariable(envSource, wsVar)).toEqual({ kind: 'unset' })

    const invalidVar = new KeyVariable('INVALID_VAR')
    const failed = readKeyVariable(envSource, invalidVar)
    expect(failed.kind).toBe('failed')
    if (failed.kind === 'failed') {
      expect(failed.reason).toContain('$INVALID_VAR')
    }

    // Mutate backing env record and verify cached first resolutions are returned
    record['TYPESAFE_API_KEY'] = 'sk-mutated-should-not-be-read'
    record['WHITESPACE_VAR'] = 'sk-now-set-should-not-be-read'
    const tsVar = envKeys.variable('typesafe_key')
    expect(tsVar).not.toBeNull()
    if (tsVar !== null) {
      const secondTs = readKeyVariable(envSource, tsVar)
      expect(secondTs.kind).toBe('set')
      if (secondTs.kind === 'set') expect(secondTs.key.reveal()).toBe('sk-approved-typesafe')
    }
    expect(readKeyVariable(envSource, wsVar)).toEqual({ kind: 'unset' })
  })
})

describe('Receipts', () => {
  test('note, failed, fellBack dedup + MAX_FALLBACKS=8 + dropped + JSON round-trip', () => {
    const receipts = new Receipts()
    receipts.note('stop_gate', 'line1\n   line2   ' + 'x'.repeat(250))
    const s1 = receipts.standing('stop_gate')
    expect(s1.kind).toBe('running')
    if (s1.kind === 'running') {
      expect(s1.note?.length).toBe(200)
      expect(s1.note?.endsWith('…')).toBe(true)
      expect(s1.note).not.toContain('\n')
    }

    for (let i = 0; i < 10; i += 1) {
      receipts.fellBack('stop_gate', `fallback-${i}`)
    }
    receipts.fellBack('stop_gate', 'fallback-0') // duplicate ignored
    const s2 = receipts.standing('stop_gate')
    expect(s2.kind).toBe('running')
    if (s2.kind === 'running') {
      expect(s2.fallbacks).toHaveLength(8)
      expect(s2.dropped).toBe(2)
    }

    receipts.failed('edit_scorecard', new Error('boom\ndetail'))
    receipts.note('edit_scorecard', 'ignored after failure')
    receipts.fellBack('edit_scorecard', 'ignored after failure')
    expect(receipts.standing('edit_scorecard')).toEqual({ kind: 'failed', reason: 'boom detail' })

    const json = receipts.toJSON()
    const restored = Receipts.fromJSON(json)
    expect(restored.standing('stop_gate')).toEqual(receipts.standing('stop_gate'))
    expect(restored.standing('edit_scorecard')).toEqual({ kind: 'failed', reason: 'boom detail' })

    const malformed = Receipts.fromJSON({ stop_gate: { kind: 'bogus' }, unknown_feature: { kind: 'failed', reason: 'x' } })
    expect(malformed.standing('stop_gate')).toEqual({ kind: 'running', note: null, fallbacks: [], dropped: 0 })
    expect(oneLine('  hello \n  world ')).toBe('hello world')
  })
})

describe('store.ts', () => {
  test('resolveDataDir precedence ignores host AGY_MODPACK_DATA_DIR when explicit env provided', () => {
    expect(
      resolveDataDir({
        AGY_MODPACK_DATA_DIR: '/custom/agy',
        PLUGIN_DATA: '/custom/plugin',
        HOME: '/home/tester',
      }),
    ).toBe('/custom/agy')

    expect(
      resolveDataDir({
        PLUGIN_DATA: '/custom/plugin',
        HOME: '/home/tester',
      }),
    ).toBe('/custom/plugin')

    expect(
      resolveDataDir({
        AGY_MODPACK_DATA_DIR: '   ',
        PLUGIN_DATA: '',
        HOME: '/home/tester',
      }),
    ).toBe('/home/tester/.gemini/antigravity-cli/plugin_data/agy-modpack')
  })

  test('VersionedFileStore CAS semantics and corrupt envelope error', async () => {
    const dir = await makeTempDir()
    const store = new VersionedFileStore(dir)

    expect(await store.get('proj-a')).toEqual({ value: undefined, version: 0 })
    expect(await store.set('proj-a', { count: 1 }, 1)).toBe(false)
    expect(await store.set('proj-a', { count: 1 }, 0)).toBe(true)

    const v1 = await store.get('proj-a')
    expect(v1).toEqual({ value: { count: 1 }, version: 1 })
    expect(await store.set('proj-a', { count: 2 }, 0)).toBe(false)
    expect(await store.set('proj-a', { count: 2 }, 1)).toBe(true)
    expect(await store.get('proj-a')).toEqual({ value: { count: 2 }, version: 2 })

    const files = await fs.readdir(path.join(dir, 'decision-memory'), { withFileTypes: true })
    const jsonFile = files.find((f) => f.name.endsWith('.json'))
    expect(jsonFile).toBeDefined()
    await fs.writeFile(path.join(dir, 'decision-memory', jsonFile?.name ?? ''), '{"version": 0, "value": 1}', { encoding: 'utf8' })
    await expect(store.get('proj-a')).rejects.toThrow('corrupt versioned store envelope')
  })

  test('saveConfigValue, resetConfig, and conversation state atomic persistence', async () => {
    const dir = await makeTempDir()

    const secretRefusal = await saveConfigValue(dir, 'typesafe_key', 'sk-nope')
    expect(secretRefusal.ok).toBe(false)
    expect(await loadRawConfig(dir)).toEqual({})

    const okDiag = await saveConfigValue(dir, 'diagrams', true)
    expect(okDiag.ok).toBe(true)
    const okCheck = await saveConfigValue(dir, 'diagram_check', true)
    expect(okCheck.ok).toBe(true)
    const parsed = await loadParsedConfig(dir)
    expect(parsed.config.diagrams.enabled).toBe(true)
    expect(parsed.config.diagram_check.enabled).toBe(true)

    const badReset = await resetConfig(dir, 'unknown_key')
    expect(badReset.ok).toBe(false)

    const singleReset = await resetConfig(dir, 'diagram_check')
    expect(singleReset.ok).toBe(true)
    if (singleReset.ok) {
      expect(singleReset.parsed.config.diagram_check.enabled).toBe(false)
      expect(singleReset.parsed.config.diagrams.enabled).toBe(true)
    }

    const fullReset = await resetConfig(dir)
    expect(fullReset.ok).toBe(true)
    if (fullReset.ok) {
      expect(isAllOff(fullReset.parsed.config)).toBe(true)
    }

    const initial = await loadConversationState(dir, 'conv-1')
    expect(initial).toEqual(emptyConversationState())

    await updateConversationState(dir, 'conv-1', (state) => {
      state.lastUserInput = 'implement X'
      state.pendingSteps.push({ systemMessage: 'hello', userMarkdown: 'world' })
    })
    const reloaded = await loadConversationState(dir, 'conv-1')
    expect(reloaded.lastUserInput).toBe('implement X')
    expect(reloaded.pendingSteps).toEqual([{ systemMessage: 'hello', userMarkdown: 'world' }])
  })
})

describe('status.ts', () => {
  test('formatStatus never prints secrets and reports approvals, warnings, and issues', async () => {
    const dir = await makeTempDir()
    await saveConfigValue(dir, 'stop_gate', true)
    await saveConfigValue(dir, 'ask_model', true)
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY')
    await saveConfigValue(dir, 'judge_key_variable', 'MY_CUSTOM_JUDGE_KEY')

    const secretValue = 'sk-super-secret-value-never-shown'
    const env = envFrom({
      TYPESAFE_API_KEY: secretValue,
      MY_CUSTOM_JUDGE_KEY: 'invalid key with spaces',
    })

    const out = await formatStatus(dir, env)
    expect(out).not.toContain(secretValue)
    expect(out).toContain('agy-modpack status')
    expect(out).toContain('$TYPESAFE_API_KEY is set; its key is used')
    expect(out).toContain('not approved in key_variables (OPENROUTER_API_KEY)')
    expect(out).toContain('$MY_CUSTOM_JUDGE_KEY')
    expect(out).toContain('No usable key for OpenRouter')
    expect(out).toContain('No option problems.')

    const parsed = await loadParsedConfig(dir)
    const built = buildEnvKeys(parsed)
    expect(built.variable('typesafe_key')).not.toBeNull()
    expect(built.variable('deepseek_key')).toBeNull()
  })

  test('executeConfigAction handles get, set, reset, and coercion', async () => {
    const dir = await makeTempDir()
    expect(coerceConfigValue('stop_gate', ' TRUE ')).toBe(true)
    expect(coerceConfigValue('stop_gate', 'false')).toBe(false)
    expect(coerceConfigValue('loop_guard_limit', ' 12 ')).toBe(12)

    const setRes = await executeConfigAction(dir, 'set', 'loop_guard_limit', '12')
    expect(setRes.isError).toBe(false)
    expect(setRes.changed).toBe(true)
    expect(setRes.text).toContain('12')

    const getOne = await executeConfigAction(dir, 'get', 'loop_guard_limit')
    expect(getOne.isError).toBe(false)
    expect(getOne.text).toContain('loop_guard_limit = 12')

    const getAll = await executeConfigAction(dir, 'get')
    expect(getAll.isError).toBe(false)
    expect(getAll.text).toContain('agy-modpack config')

    const secretSet = await executeConfigAction(dir, 'set', 'openrouter_key', 'sk-bad')
    expect(secretSet.isError).toBe(true)
    expect(secretSet.changed).toBe(false)

    const secretGet = await executeConfigAction(dir, 'get', 'openrouter_key')
    expect(secretGet.isError).toBe(true)

    const unknownGet = await executeConfigAction(dir, 'get', 'nope')
    expect(unknownGet.isError).toBe(true)

    const resetOne = await executeConfigAction(dir, 'reset', 'loop_guard_limit')
    expect(resetOne.isError).toBe(false)
    expect(resetOne.changed).toBe(true)
  })

  test('runProbe requires confirmation and probes loopback judge + provider routes when confirmed', async () => {
    const dir = await makeTempDir()
    let hits = 0
    const judgeServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async () => {
        hits += 1
        return new Response(JSON.stringify({ model: 'jev-1.14.0', answers: { probe: { type: 'noul', noul: 0.99 } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    servers.push(judgeServer)

    const routeServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async () => {
        hits += 1
        return new Response(
          JSON.stringify({
            model: 'openai/gpt-5.6-terra',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 5, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    servers.push(routeServer)

    let nowMs = 1000
    const host: StatusHost = {
      http: nodeHttp,
      clock: {
        now: async () => {
          nowMs += 5
          return nowMs
        },
      },
      env: envFrom({
        TYPESAFE_API_KEY: 'sk-ts-probe',
        OPENROUTER_API_KEY: 'sk-or-probe',
        AGY_MODPACK_TEST_JUDGE: `http://127.0.0.1:${judgeServer.port}`,
      }),
    }

    const unconfirmed = await runProbe(dir, host, false)
    expect(unconfirmed).toContain('Confirmation required')
    expect(hits).toBe(0)

    const nothingOn = await runProbe(dir, host, true)
    expect(nothingOn).toContain('Nothing to probe')
    expect(hits).toBe(0)

    await saveConfigValue(dir, 'stop_gate', true)
    await saveConfigValue(dir, 'decision_memory', true)
    await saveConfigValue(dir, 'key_variables', 'TYPESAFE_API_KEY, OPENROUTER_API_KEY')

    const result = await runProbe(dir, host, true, { openrouter: `http://127.0.0.1:${routeServer.port}` })
    expect(hits).toBe(2)
    expect(result).toContain('Judge (TypeSafe)')
    expect(result).toContain('jev-1.14.0')
    expect(result).toContain('OpenRouter')
    expect(result).toContain('openai/gpt-5.6-terra')
  })
})
