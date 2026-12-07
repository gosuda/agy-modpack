import { afterEach, describe, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { atomicWriteJson, atomicWriteText, loadConversationState, VersionedFileStore } from '../src/core/store'
import { decisionId, storeKey, type Memory } from '../src/features/decision-memory.lib'

type CapturedRequest = {
  readonly path: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

type MockServerHandle = {
  readonly origin: string
  readonly requests: readonly CapturedRequest[]
  readonly stop: () => void
}

type RunResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

const REPO_ROOT = path.resolve(path.dirname(decodeURIComponent(new URL(import.meta.url).pathname)), '..')
const DIST_HOOK = path.resolve(REPO_ROOT, 'dist', 'hook.mjs')
const DIST_WORKER = path.resolve(REPO_ROOT, 'dist', 'worker.mjs')
const DIST_MCP = path.resolve(REPO_ROOT, 'dist', 'mcp.mjs')
const DIST_CLI = path.resolve(REPO_ROOT, 'dist', 'cli.mjs')

const tempDirs: string[] = []
const activeServers: MockServerHandle[] = []
const activeChildren: ChildProcess[] = []

async function makeTempDir(prefix: string = 'agy-modpack-e2e-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function startMockServer(
  handler: (req: CapturedRequest, index: number) => Response | Promise<Response>,
): MockServerHandle {
  const requests: CapturedRequest[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 })
      }
      const url = new URL(request.url)
      const headers: Record<string, string> = {}
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
      const body = await request.text()
      const captured: CapturedRequest = {
        path: url.pathname,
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

function cleanEnv(
  homeDir: string,
  dataDir: string,
  extra: Readonly<Record<string, string | undefined>> = {},
): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const key of [
    'TYPESAFE_API_KEY',
    'OPENROUTER_API_KEY',
    'MINIMAX_API_KEY',
    'MOONSHOT_API_KEY',
    'ZAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'AGY_MODPACK_TEST_JUDGE',
    'AGY_MODPACK_TEST_ROUTES',
    'AGY_MODPACK_SYNC_WORKERS',
    'PLUGIN_DATA',
    'AGY_WORKSPACE_ROOT',
  ]) {
    delete env[key]
  }
  env['HOME'] = homeDir
  env['AGY_MODPACK_DATA_DIR'] = dataDir
  env['PLUGIN_ROOT'] = REPO_ROOT
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

function runCommand(
  binary: string,
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly env?: NodeJS.ProcessEnv
    readonly stdin?: string
    readonly timeoutMs?: number
  } = {},
): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(binary, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutChunks: Uint8Array[] = []
    const stderrChunks: Uint8Array[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error(`command timed out: ${binary} ${args.join(' ')}`))
    }, options.timeoutMs ?? 15_000)

    child.stdout?.on('data', (chunk) => {
      stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(chunk)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const decoder = new TextDecoder()
      resolve({
        exitCode: code ?? 1,
        stdout: decoder.decode(concatBytes(stdoutChunks)),
        stderr: decoder.decode(concatBytes(stderrChunks)),
      })
    })
    if (child.stdin !== null) {
      child.stdin.on('error', () => undefined)
      if (options.stdin !== undefined) child.stdin.write(options.stdin)
      child.stdin.end()
    }
  })
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of chunks) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function runNode(
  scriptPath: string,
  args: readonly string[],
  options: {
    readonly cwd?: string
    readonly env?: NodeJS.ProcessEnv
    readonly stdin?: string
  } = {},
): Promise<RunResult> {
  return runCommand('node', [scriptPath, ...args], options)
}

function judgeResponseFor(bodyText: string, defectProb: number = 0.05, cleanProb: number = 0.9, noulProb: number = 0.05): Response {
  const parsed = JSON.parse(bodyText) as {
    readonly questions?: Readonly<Record<string, { readonly type?: string }>>
  }
  const questions = parsed.questions ?? {}
  const answers: Record<string, unknown> = {}
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === 'noul') {
      answers[id] = { type: 'noul', noul: id === 'is_executable_code' ? 0.95 : id === 'touches_shared_state' ? 0.1 : noulProb }
    } else {
      answers[id] = { type: 'score', probabilities: { '0': defectProb, '1': Math.max(0, 1 - defectProb - cleanProb), '2': cleanProb } }
    }
  }
  return new Response(JSON.stringify({ answers, model: 'jev-1.14.0' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function providerMessagesJson(text: string, model: string = 'openai/gpt-5.6-terra'): Response {
  return new Response(
    JSON.stringify({
      model,
      content: [{ type: 'text', text }],
      usage: { input_tokens: 15, output_tokens: 8 },
      stop_reason: 'end_turn',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

type RpcMessage = {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: string
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

class McpClient {
  readonly #child: ChildProcess
  readonly #queue: RpcMessage[] = []
  readonly #waiters: Array<{ readonly resolve: (msg: RpcMessage) => void; readonly reject: (err: Error) => void }> = []
  readonly #decoder = new TextDecoder()
  #buffer = ''
  readonly #closed: Promise<number>

  constructor(env: NodeJS.ProcessEnv, cwd: string) {
    this.#child = spawn('node', [DIST_MCP], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    activeChildren.push(this.#child)
    this.#closed = new Promise<number>((resolve) => {
      this.#child.on('close', (code) => {
        const idx = activeChildren.indexOf(this.#child)
        if (idx >= 0) activeChildren.splice(idx, 1)
        while (this.#waiters.length > 0) {
          this.#waiters.shift()?.reject(new Error(`MCP server closed with code ${code ?? 1}`))
        }
        resolve(code ?? 1)
      })
    })
    this.#child.stdout?.on('data', (chunk) => {
      this.#buffer += this.#decoder.decode(chunk)
      for (;;) {
        const nl = this.#buffer.indexOf('\n')
        if (nl < 0) break
        const line = this.#buffer.slice(0, nl).trim()
        this.#buffer = this.#buffer.slice(nl + 1)
        if (line === '') continue
        let msg: RpcMessage
        try {
          msg = JSON.parse(line) as RpcMessage
        } catch (error) {
          const err = new Error(`invalid JSON from MCP stdout: ${error instanceof Error ? error.message : String(error)} (${line})`)
          const waiter = this.#waiters.shift()
          if (waiter !== undefined) waiter.reject(err)
          continue
        }
        const waiter = this.#waiters.shift()
        if (waiter !== undefined) waiter.resolve(msg)
        else this.#queue.push(msg)
      }
    })
  }

  sendRaw(line: string): void {
    this.#child.stdin?.write(line + '\n')
  }

  send(msg: unknown): void {
    this.sendRaw(JSON.stringify(msg))
  }

  nextMessage(timeoutMs: number = 10_000): Promise<RpcMessage> {
    const queued = this.#queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    return new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#waiters.indexOf(waiter)
        if (idx >= 0) this.#waiters.splice(idx, 1)
        reject(new Error('timed out waiting for MCP message'))
      }, timeoutMs)
      const waiter = {
        resolve: (msg: RpcMessage): void => {
          clearTimeout(timer)
          resolve(msg)
        },
        reject: (err: Error): void => {
          clearTimeout(timer)
          reject(err)
        },
      }
      this.#waiters.push(waiter)
    })
  }

  async request(id: number, method: string, params?: unknown): Promise<{ readonly response: RpcMessage; readonly notifications: readonly RpcMessage[] }> {
    this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    const notifications: RpcMessage[] = []
    for (;;) {
      const msg = await this.nextMessage()
      if (msg.id === id) return { response: msg, notifications }
      notifications.push(msg)
    }
  }

  async close(): Promise<number> {
    this.#child.stdin?.end()
    return this.#closed
  }
}

afterEach(async () => {
  while (activeChildren.length > 0) {
    const child = activeChildren.pop()
    if (child !== undefined) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Already exited.
      }
    }
  }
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

describe('Negative Controls', () => {
  test('NC1: Default-all-off makes 0 HTTP calls and 0 blocks across all 6 hook events', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    const transcriptPath = path.join(root, 'transcript.jsonl')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })
    await fs.mkdir(workspace, { recursive: true })
    await atomicWriteText(
      transcriptPath,
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '```mermaid\ngraph TD;\nA-->B;\n```' }) + '\n',
    )

    const counter = startMockServer(() => new Response('unexpected', { status: 500 }))
    const env = cleanEnv(homeDir, dataDir, {
      AGY_MODPACK_TEST_JUDGE: counter.origin,
      AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: counter.origin }),
      TYPESAFE_API_KEY: 'ts-unused',
      OPENROUTER_API_KEY: 'or-unused',
      AGY_MODPACK_SYNC_WORKERS: '1',
    })

    const payloads: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['SessionStart', { conversationId: 'nc1', workspacePaths: [workspace], modelName: 'claude-sonnet-4-5' }],
      ['PreInvocation', { conversationId: 'nc1', workspacePaths: [workspace], lastUserInput: 'Fix everything immediately please.' }],
      ['PreToolUse', { conversationId: 'nc1', workspacePaths: [workspace], toolCall: { name: 'write_file', args: { Path: 'diagram.mmd', Content: 'graph TD; A-->B;' } } }],
      ['PostToolUse', { conversationId: 'nc1', workspacePaths: [workspace], toolCall: { name: 'write_file', args: { Path: 'diagram.mmd', Content: 'graph TD; A-->B;' } } }],
      ['PostInvocation', { conversationId: 'nc1', workspacePaths: [workspace], transcriptPath }],
      ['Stop', { conversationId: 'nc1', workspacePaths: [workspace], transcriptPath, terminationReason: 'NO_TOOL_CALL' }],
    ]

    for (const [eventName, body] of payloads) {
      const res = await runNode(DIST_HOOK, [eventName], {
        cwd: workspace,
        env,
        stdin: JSON.stringify(body),
      })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toBe('{}\n')
    }
    expect(counter.requests).toHaveLength(0)
  })

  test('NC2: Malformed stdin, invalid JSON, and unknown events/methods handled safely across hook, worker, and mcp', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })
    const env = cleanEnv(homeDir, dataDir)

    // hook.mjs (default all-off): empty stdin, invalid JSON, unknown event
    for (const [eventName, stdin] of [
      ['PreToolUse', ''],
      ['PreToolUse', '{not valid json'],
      ['UnknownHookEvent', JSON.stringify({ conversationId: 'nc2' })],
    ] as const) {
      const res = await runNode(DIST_HOOK, [eventName], { cwd: root, env, stdin })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toBe('{}\n')
    }

    // hook.mjs (active features so readStdinText + parsePayload + event switch execute)
    await atomicWriteJson(path.join(dataDir, 'config.json'), { loop_guard: true, stream_rules: true })
    for (const [eventName, stdin] of [
      ['PreToolUse', ''],
      ['PreToolUse', '{not valid json'],
      ['PreToolUse', '[]'],
      ['UnknownHookEvent', JSON.stringify({ conversationId: 'nc2-active' })],
    ] as const) {
      const res = await runNode(DIST_HOOK, [eventName], { cwd: root, env, stdin })
      expect(res.exitCode).toBe(0)
      expect(res.stdout).toBe('{}\n')
    }

    // worker.mjs: empty stdin, invalid JSON, bad schema
    for (const stdin of ['', '{bad-json', JSON.stringify({ kind: 'unknown-kind' })]) {
      const res = await runNode(DIST_WORKER, [], { cwd: root, env, stdin })
      expect(res.exitCode).toBe(0)
    }

    // mcp.mjs: invalid JSON (-32700), invalid request (-32600), unknown method (-32601), still alive for ping
    const mcp = new McpClient(env, root)
    try {
      mcp.sendRaw('{not-json')
      const parseErr = await mcp.nextMessage()
      expect(parseErr.error?.code).toBe(-32700)

      mcp.send({ jsonrpc: '2.0', id: 1, bad: true })
      const invalidReq = await mcp.nextMessage()
      expect(invalidReq.error?.code).toBe(-32600)

      const unknownMethod = await mcp.request(2, 'nonexistent/method')
      expect(unknownMethod.response.error?.code).toBe(-32601)

      const ping = await mcp.request(3, 'ping')
      expect(ping.response.result).toEqual({})
    } finally {
      await mcp.close()
    }
  })

  test('NC3: Secret config keys refused via cli.mjs and mcp.mjs and never written to config.json', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })
    const env = cleanEnv(homeDir, dataDir)

    const cliRes = await runNode(DIST_CLI, ['config', 'set', 'typesafe_key', 'sk-secret123'], { cwd: root, env })
    expect(cliRes.exitCode).toBe(1)
    expect(cliRes.stdout).toContain('Refused typesafe_key')
    expect(cliRes.stdout).toContain('TYPESAFE_API_KEY')

    const mcp = new McpClient(env, root)
    try {
      await mcp.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
      const setRes = await mcp.request(2, 'tools/call', {
        name: 'modpack_config',
        arguments: { action: 'set', key: 'openrouter_key', value: 'sk-or-secret456' },
      })
      const payload = setRes.response.result as { readonly isError?: boolean; readonly content?: readonly { readonly text: string }[] }
      expect(payload.isError).toBe(true)
      expect(payload.content?.[0]?.text).toContain('OPENROUTER_API_KEY')
    } finally {
      await mcp.close()
    }

    const configExists = await fs.stat(path.join(dataDir, 'config.json')).catch(() => null)
    if (configExists !== null) {
      const raw = await fs.readFile(path.join(dataDir, 'config.json'), 'utf8')
      expect(raw).not.toContain('sk-secret123')
      expect(raw).not.toContain('sk-or-secret456')
    }
  })

  test('NC4: Outbound redaction enforced on EVERY outbound HTTP call across judge and provider routes', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    const rulesDir = path.join(workspace, '.agents', 'rules')
    const transcriptPath = path.join(root, 'transcript.jsonl')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })
    await fs.mkdir(rulesDir, { recursive: true })

    const rawTypesafeKey = 'ts-test-secret-value-12345'
    const rawOpenrouterKey = 'or-test-secret-value-67890'
    const rawAnthropic = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'
    const rawGithub = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD'
    const rawAws = 'AKIAIOSFODNN7EXAMPLE'
    const rawPrivateKey = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----'
    const sensitiveTokens = [rawTypesafeKey, rawOpenrouterKey, rawAnthropic, rawGithub, rawAws, 'BEGIN PRIVATE KEY', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj']

    await atomicWriteText(
      path.join(rulesDir, 'check-edit-secrets.md'),
      [
        '---',
        'description: Flag hardcoded credentials in edits',
        'scope: [tool:write(*), tool:edit(*)]',
        'question: Does the edit contain questionable tokens?',
        '---',
        'Never expose credentials in edits.',
        '',
      ].join('\n'),
    )
    await atomicWriteText(
      path.join(rulesDir, 'check-prose-secrets.md'),
      [
        '---',
        'description: Flag hardcoded credentials in replies',
        'scope: text',
        'question: Does the reply contain questionable tokens?',
        '---',
        'Never expose credentials in replies.',
        '',
      ].join('\n'),
    )
    await atomicWriteText(
      path.join(workspace, 'AGENTS.md'),
      `Project guidance: never leak ${rawAnthropic} or ${rawAws}.\n`,
    )
    await atomicWriteText(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: `Always enforce strict validation and never expose ${rawOpenrouterKey} or ${rawGithub}.`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: `Checked files; avoided ${rawTypesafeKey}, ${rawAnthropic}, and:\n${rawPrivateKey}`,
        }),
      ].join('\n') + '\n',
    )

    const judgeServer = startMockServer((req) => {
      const parsed = JSON.parse(req.body) as { readonly questions?: Readonly<Record<string, { readonly type?: string }>> }
      if (parsed.questions !== undefined && 'q0' in parsed.questions) {
        return new Response(JSON.stringify({ answers: { q0: { type: 'noul', noul: 0.85 } }, model: 'jev-1.14.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return judgeResponseFor(req.body, 0.05, 0.9, 0.05)
    })

    const routeServer = startMockServer((req) => {
      const parsed = JSON.parse(req.body) as { readonly system?: string }
      const sys = parsed.system ?? ''
      if (sys.includes('PROJECT DECISIONS')) {
        return providerMessagesJson(
          JSON.stringify({
            deltas: [
              {
                kind: 'constraint',
                statement: 'Always enforce strict validation on boundaries.',
                source: 'explicit_user',
                evidence: 'Always enforce strict validation',
                friction: { corrective: false, regression: false, subtle: true },
              },
            ],
          }),
        )
      }
      if (sys.includes('decision memory consolidator')) {
        return providerMessagesJson(
          JSON.stringify({
            decisions: [{ area: 'architecture', topic: 'Validation', statement: 'Always enforce strict validation on boundaries.' }],
          }),
        )
      }
      if (sys.includes('Turn watchdog')) {
        return providerMessagesJson(JSON.stringify({ notes: [{ severity: 'concern', note: 'Verify validation boundary.' }] }))
      }
      return providerMessagesJson('Redaction verified.')
    })

    await atomicWriteJson(path.join(dataDir, 'config.json'), {
      stop_gate: true,
      edit_scorecard: true,
      edit_scorecard_cadence: 'each-edit',
      judged_rules: true,
      ask_model: true,
      decision_memory: true,
      decision_memory_consolidate_minutes: 5,
      turn_watchdog: true,
      turn_watchdog_interval: 1,
      key_variables: 'TYPESAFE_API_KEY,OPENROUTER_API_KEY',
    })

    const env = cleanEnv(homeDir, dataDir, {
      TYPESAFE_API_KEY: rawTypesafeKey,
      OPENROUTER_API_KEY: rawOpenrouterKey,
      AGY_MODPACK_TEST_JUDGE: judgeServer.origin,
      AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: routeServer.origin }),
      AGY_MODPACK_SYNC_WORKERS: '1',
    })

    const secretBlock = `const creds = ["${rawTypesafeKey}", "${rawOpenrouterKey}", "${rawAnthropic}", "${rawGithub}", "${rawAws}"];\n/* ${rawPrivateKey} */`
    const userPrompt = `Always enforce strict validation and never expose ${rawOpenrouterKey} or ${rawGithub}.`

    // 1. PreToolUse -> edit_scorecard (judge)
    const preTool = await runNode(DIST_HOOK, ['PreToolUse'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'nc4',
        workspacePaths: [workspace],
        lastUserInput: userPrompt,
        toolCall: { name: 'write_file', args: { Path: 'src/app.ts', Content: secretBlock } },
      }),
    })
    expect(preTool.exitCode).toBe(0)

    // 2. PostToolUse -> judged_rules (judge)
    const postTool = await runNode(DIST_HOOK, ['PostToolUse'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'nc4',
        workspacePaths: [workspace],
        toolCall: { name: 'write_file', args: { Path: 'src/app.ts', Content: secretBlock } },
      }),
    })
    expect(postTool.exitCode).toBe(0)

    // 3. PostInvocation -> judged_rules (judge)
    const postInv = await runNode(DIST_HOOK, ['PostInvocation'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'nc4',
        workspacePaths: [workspace],
        transcriptPath,
      }),
    })
    expect(postInv.exitCode).toBe(0)

    // 4. Stop -> stop_gate (judge) + turn_watchdog (route) + decision_memory extract & consolidate (route)
    const stopRes = await runNode(DIST_HOOK, ['Stop'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'nc4',
        workspacePaths: [workspace],
        transcriptPath,
        lastUserInput: userPrompt,
        terminationReason: 'NO_TOOL_CALL',
      }),
    })
    expect(stopRes.exitCode).toBe(0)

    // 5. MCP ask_model -> ask_model (route)
    const mcp = new McpClient(env, workspace)
    try {
      await mcp.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'nc4', version: '1' } })
      const askRes = await mcp.request(2, 'tools/call', {
        name: 'ask_model',
        arguments: { prompt: `Audit these tokens: ${secretBlock}` },
      })
      const toolOut = askRes.response.result as { readonly isError?: boolean }
      expect(toolOut.isError).toBeFalsy()
    } finally {
      await mcp.close()
    }

    // Verify all judge + route calls occurred and EVERY single captured request body was redacted.
    expect(judgeServer.requests.length).toBeGreaterThanOrEqual(4)
    expect(routeServer.requests.length).toBeGreaterThanOrEqual(4)

    const allBodies = [...judgeServer.requests, ...routeServer.requests].map((r) => r.body)
    for (const body of allBodies) {
      expect(body).toContain('⟦SECRET:')
      expect(body).toContain('REDACTED⟧')
      for (const token of sensitiveTokens) {
        expect(body).not.toContain(token)
      }
    }
  })
})

describe('Full Hook Lifecycle E2E', () => {
  test('SessionStart, PreToolUse, PostToolUse, PostInvocation, PreInvocation, and Stop lifecycle via node dist/hook.mjs', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    const rulesDir = path.join(workspace, '.agents', 'rules')
    const transcriptPath = path.join(root, 'transcript.jsonl')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })
    await fs.mkdir(rulesDir, { recursive: true })

    await atomicWriteText(
      path.join(rulesDir, 'no-eval.md'),
      [
        '---',
        'description: Block eval in bash',
        'condition: "eval\\\\("',
        'scope: tool:bash',
        'interruptMode: tool-only',
        '---',
        'Do not run eval.',
        '',
      ].join('\n'),
    )
    await atomicWriteText(
      path.join(rulesDir, 'no-bad-prose.md'),
      [
        '---',
        'description: Interrupt bad prose',
        'condition: "FORBIDDEN_PHRASE"',
        'scope: text',
        'interruptMode: prose-only',
        '---',
        'Never emit FORBIDDEN_PHRASE.',
        '',
      ].join('\n'),
    )

    // Seed one project decision for SessionStart injection.
    const memStore = new VersionedFileStore(dataDir)
    const seededMemory: Memory = {
      version: 1,
      decisions: [{ area: 'architecture', topic: 'E2E', statement: 'Keep hooks stateless across subprocess boundaries.' }],
      queue: [],
      consolidatedAt: 0,
      failure: null,
    }
    await memStore.set(storeKey(workspace), seededMemory, 0)

    const judgeServer = startMockServer((req) => {
      const parsed = JSON.parse(req.body) as { readonly state?: { readonly file?: string } }
      if (parsed.state?.file !== undefined) {
        return judgeResponseFor(req.body, 0.85, 0.05, 0.05)
      }
      // Stop gate returns risk 0.95 -> blocks once.
      return judgeResponseFor(req.body, 0.95, 0.02, 0.05)
    })

    const routeServer = startMockServer((req) => {
      const parsed = JSON.parse(req.body) as { readonly system?: string }
      const sys = parsed.system ?? ''
      if (sys.includes('PROJECT DECISIONS')) {
        return providerMessagesJson(
          JSON.stringify({
            deltas: [
              {
                kind: 'product_decision',
                statement: 'Prefer JSON-RPC stdio transport for MCP.',
                source: 'explicit_user',
                evidence: 'Prefer JSON-RPC stdio transport',
                friction: { corrective: false, regression: false, subtle: true },
              },
            ],
          }),
        )
      }
      if (sys.includes('decision memory consolidator')) {
        return providerMessagesJson(
          JSON.stringify({
            decisions: [
              { area: 'architecture', topic: 'E2E', statement: 'Keep hooks stateless across subprocess boundaries.' },
              { area: 'product', topic: 'MCP', statement: 'Prefer JSON-RPC stdio transport for MCP.' },
            ],
          }),
        )
      }
      return providerMessagesJson(JSON.stringify({ notes: [{ severity: 'concern', note: 'Double-check hook stderr output.' }] }))
    })

    await atomicWriteJson(path.join(dataDir, 'config.json'), {
      model_tuning: true,
      diagrams: true,
      diagrams_default_engine: 'nomnoml',
      diagrams_mermaid_policy: 'block',
      diagram_check: true,
      diagram_check_written_files: true,
      decision_memory: true,
      stream_rules: true,
      loop_guard: true,
      loop_guard_limit: 2,
      edit_scorecard: true,
      edit_scorecard_cadence: 'each-edit',
      stop_gate: true,
      turn_watchdog: true,
      turn_watchdog_interval: 1,
      key_variables: 'TYPESAFE_API_KEY,OPENROUTER_API_KEY',
    })

    const env = cleanEnv(homeDir, dataDir, {
      TYPESAFE_API_KEY: 'ts-e2e-key',
      OPENROUTER_API_KEY: 'or-e2e-key',
      AGY_MODPACK_TEST_JUDGE: judgeServer.origin,
      AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: routeServer.origin }),
      AGY_MODPACK_SYNC_WORKERS: '1',
    })

    // 1. SessionStart
    const ss = await runNode(DIST_HOOK, ['SessionStart'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        modelName: 'claude-opus-4-6',
      }),
    })
    expect(ss.exitCode).toBe(0)
    const ssOut = JSON.parse(ss.stdout) as { readonly injectSteps?: readonly { readonly systemMessage: { readonly systemMessage: string } }[] }
    expect(ssOut.injectSteps?.length).toBe(3)
    const combinedSs = ssOut.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? ''
    expect(combinedSs).toContain('## Diagrams')
    expect(combinedSs).toContain('## Project decisions')

    // 2. PreToolUse: loop_guard allows 2, denies 3rd
    for (let i = 0; i < 2; i += 1) {
      const okCall = await runNode(DIST_HOOK, ['PreToolUse'], {
        cwd: workspace,
        env,
        stdin: JSON.stringify({
          conversationId: 'life-1',
          workspacePaths: [workspace],
          toolCall: { name: 'run_command', args: { CommandLine: 'echo ok', toolSummary: `Run ${i}` } },
        }),
      })
      expect(JSON.parse(okCall.stdout)).toEqual({})
    }
    const loopBlocked = await runNode(DIST_HOOK, ['PreToolUse'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        toolCall: { name: 'run_command', args: { CommandLine: 'echo ok', toolSummary: 'Run 3' } },
      }),
    })
    expect((JSON.parse(loopBlocked.stdout) as { readonly decision?: string }).decision).toBe('deny')

    // Reset loop guard streak by running a successful different tool in PostToolUse
    await runNode(DIST_HOOK, ['PostToolUse'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        toolCall: { name: 'read_file', args: { Path: 'README.md' } },
      }),
    })

    // 3. PreToolUse: stream_rules blocks eval(
    const streamBlocked = await runNode(DIST_HOOK, ['PreToolUse'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        toolCall: { name: 'run_command', args: { CommandLine: 'eval(foo)' } },
      }),
    })
    expect((JSON.parse(streamBlocked.stdout) as { readonly decision?: string }).decision).toBe('deny')

    // 4. PreToolUse: diagrams blocks .mmd
    const mmdBlocked = await runNode(DIST_HOOK, ['PreToolUse'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        toolCall: { name: 'write_file', args: { Path: 'arch.mmd', Content: 'graph TD; A-->B;' } },
      }),
    })
    expect((JSON.parse(mmdBlocked.stdout) as { readonly decision?: string }).decision).toBe('deny')

    // 5. PreToolUse: diagram_check blocks invalid .nomnoml
    const nomBlocked = await runNode(DIST_HOOK, ['PreToolUse'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        toolCall: { name: 'write_file', args: { Path: 'bad.nomnoml', Content: '[broken' } },
      }),
    })
    expect((JSON.parse(nomBlocked.stdout) as { readonly decision?: string }).decision).toBe('deny')

    // 6. PreToolUse: edit_scorecard denies on FAIL, then allows exact retry
    const editCall = {
      conversationId: 'life-1',
      workspacePaths: [workspace],
      toolCall: { name: 'write_file', args: { Path: 'src/mod.ts', Content: 'export const x = 1\n' } },
    }
    const editDenied = await runNode(DIST_HOOK, ['PreToolUse'], { cwd: workspace, env, stdin: JSON.stringify(editCall) })
    expect((JSON.parse(editDenied.stdout) as { readonly decision?: string }).decision).toBe('deny')

    const judgeCallsBeforeRetry = judgeServer.requests.length
    const editRetried = await runNode(DIST_HOOK, ['PreToolUse'], { cwd: workspace, env, stdin: JSON.stringify(editCall) })
    expect(JSON.parse(editRetried.stdout)).toEqual({})
    expect(judgeServer.requests).toHaveLength(judgeCallsBeforeRetry)

    // 7. PostInvocation: stream_rules + diagrams return injectSteps + terminationBehavior: 'force_continue'
    await atomicWriteText(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Prefer JSON-RPC stdio transport over HTTP for local MCP.' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: 'Note FORBIDDEN_PHRASE here.\n\n```mermaid\ngraph TD\n  A --> B\n```',
        }),
      ].join('\n') + '\n',
    )
    const postInv = await runNode(DIST_HOOK, ['PostInvocation'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        transcriptPath,
      }),
    })
    const postInvOut = JSON.parse(postInv.stdout) as {
      readonly terminationBehavior?: string
      readonly injectSteps?: readonly unknown[]
    }
    expect(postInvOut.terminationBehavior).toBe('force_continue')
    expect((postInvOut.injectSteps ?? []).length).toBeGreaterThanOrEqual(2)

    // 8. Stop: stop_gate blocks once when continuationActive=false and risk >= 0.9
    const stopBlock = await runNode(DIST_HOOK, ['Stop'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
    })
    const stopBlockOut = JSON.parse(stopBlock.stdout) as { readonly decision?: string; readonly reason?: string }
    expect(stopBlockOut.decision).toBe('continue')
    expect(stopBlockOut.reason).toContain('Stop gate review')

    // 9. Stop with continuationActive=true settles and runs watchdog + decision_memory sync workers
    const stopSettle = await runNode(DIST_HOOK, ['Stop'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
        transcriptPath,
        lastUserInput: 'Prefer JSON-RPC stdio transport over HTTP for local MCP.',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: true,
      }),
    })
    expect(JSON.parse(stopSettle.stdout)).toEqual({})

    // Verify decision memory consolidated the new decision
    const savedMem = (await memStore.get(storeKey(workspace))).value as Memory
    expect(savedMem.decisions.some((d) => d.statement.includes('JSON-RPC stdio'))).toBe(true)

    // 10. PreInvocation drains queued watchdog step into injectSteps
    const preInv = await runNode(DIST_HOOK, ['PreInvocation'], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        conversationId: 'life-1',
        workspacePaths: [workspace],
      }),
    })
    const preInvOut = JSON.parse(preInv.stdout) as {
      readonly injectSteps?: readonly { readonly systemMessage: { readonly systemMessage: string } }[]
    }
    expect(preInvOut.injectSteps?.some((s) => s.systemMessage.systemMessage.includes('Turn watchdog'))).toBe(true)
  })
})

describe('Worker Subprocess E2E', () => {
  test('node dist/worker.mjs runs extract, consolidate, and watchdog jobs against loopback provider', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'ws')
    const transcriptPath = path.join(root, 'transcript.jsonl')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })
    await fs.mkdir(workspace, { recursive: true })

    await atomicWriteText(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Always isolate test temp dirs per test case.' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Isolated temp dirs configured.' }),
      ].join('\n') + '\n',
    )

    const routeServer = startMockServer((req) => {
      const parsed = JSON.parse(req.body) as { readonly system?: string }
      const sys = parsed.system ?? ''
      if (sys.includes('PROJECT DECISIONS')) {
        return providerMessagesJson(
          JSON.stringify({
            deltas: [
              {
                kind: 'constraint',
                statement: 'Always isolate test temp dirs per test case.',
                source: 'explicit_user',
                evidence: 'Always isolate test temp dirs',
                friction: { corrective: false, regression: false, subtle: true },
              },
            ],
          }),
        )
      }
      if (sys.includes('decision memory consolidator')) {
        return providerMessagesJson(
          JSON.stringify({
            decisions: [{ area: 'style', topic: 'Testing', statement: 'Always isolate test temp dirs per test case.' }],
          }),
        )
      }
      return providerMessagesJson(
        JSON.stringify({
          notes: [{ severity: 'concern', note: 'Verify afterEach cleanup deletes nested files.' }],
        }),
      )
    })

    await atomicWriteJson(path.join(dataDir, 'config.json'), {
      decision_memory: true,
      decision_memory_consolidate_minutes: 60,
      turn_watchdog: true,
      turn_watchdog_interval: 1,
      key_variables: 'OPENROUTER_API_KEY',
    })

    const env = cleanEnv(homeDir, dataDir, {
      OPENROUTER_API_KEY: 'or-worker-key',
      AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: routeServer.origin }),
    })

    // 1. Extract job (consolidateMinutes=60 means consolidatedAt=0 is still due immediately, or test separate consolidate too)
    // Set consolidatedAt to Date.now() first so extract queues without consolidating, then explicit consolidate merges!
    const store = new VersionedFileStore(dataDir)
    await store.set(
      storeKey(workspace),
      { version: 1, decisions: [], queue: [], consolidatedAt: Date.now(), failure: null } satisfies Memory,
      0,
    )

    const extractRes = await runNode(DIST_WORKER, [], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        kind: 'extract',
        dataDir,
        pluginDir: REPO_ROOT,
        conversationId: 'worker-1',
        workspaceRoot: workspace,
        transcriptPath,
        prompt: 'Always isolate test temp dirs per test case.',
      }),
    })
    expect(extractRes.exitCode).toBe(0)
    const afterExtract = (await store.get(storeKey(workspace))).value as Memory
    expect(afterExtract.queue).toHaveLength(1)
    expect(afterExtract.decisions).toHaveLength(0)

    // 2. Consolidate job
    const consolidateRes = await runNode(DIST_WORKER, [], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        kind: 'consolidate',
        dataDir,
        pluginDir: REPO_ROOT,
        conversationId: 'worker-1',
        workspaceRoot: workspace,
      }),
    })
    expect(consolidateRes.exitCode).toBe(0)
    const afterConsolidate = (await store.get(storeKey(workspace))).value as Memory
    expect(afterConsolidate.queue).toHaveLength(0)
    expect(afterConsolidate.decisions).toHaveLength(1)

    // 3. Watchdog job
    const watchdogRes = await runNode(DIST_WORKER, [], {
      cwd: workspace,
      env,
      stdin: JSON.stringify({
        kind: 'watchdog',
        dataDir,
        pluginDir: REPO_ROOT,
        conversationId: 'worker-1',
        workspaceRoot: workspace,
        transcriptPath,
      }),
    })
    expect(watchdogRes.exitCode).toBe(0)
    const state = await loadConversationState(dataDir, 'worker-1')
    expect(state.pendingSteps.length).toBeGreaterThanOrEqual(1)
    expect(state.pendingSteps[0]?.systemMessage).toContain('Verify afterEach cleanup')
  })
})

describe('MCP Server Subprocess E2E', () => {
  test('stateful JSON-RPC session exercises initialization, tools/list_changed, and all 11 MCP tools', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    const workspace = path.join(root, 'git-ws')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })
    await fs.mkdir(workspace, { recursive: true })

    // Prepare a real temporary git repo for review_prepare / review_submit.
    const gitEnv = cleanEnv(homeDir, dataDir, {
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    })
    expect((await runCommand('git', ['init'], { cwd: workspace, env: gitEnv })).exitCode).toBe(0)
    await atomicWriteText(path.join(workspace, 'src.ts'), 'export function add(a: number, b: number): number {\n  return a + b\n}\n')
    expect((await runCommand('git', ['add', 'src.ts'], { cwd: workspace, env: gitEnv })).exitCode).toBe(0)
    expect((await runCommand('git', ['commit', '-m', 'init'], { cwd: workspace, env: gitEnv })).exitCode).toBe(0)
    await atomicWriteText(path.join(workspace, 'src.ts'), 'export function add(a: number, b: number): number {\n  return a - b\n}\n')

    // Pre-seed one decision for decisions_list & decisions_delete.
    const decisionText = 'Keep MCP stdio messages newline-delimited JSON.'
    const decisionHex = decisionId(decisionText)
    const store = new VersionedFileStore(dataDir)
    await store.set(
      storeKey(workspace),
      {
        version: 1,
        decisions: [{ area: 'architecture', topic: 'MCP', statement: decisionText }],
        queue: [],
        consolidatedAt: Date.now(),
        failure: null,
      } satisfies Memory,
      0,
    )

    const judgeServer = startMockServer((req) => judgeResponseFor(req.body, 0.05, 0.9, 0.05))
    const routeServer = startMockServer(() => providerMessagesJson('ok from mock openrouter'))

    const env = cleanEnv(homeDir, dataDir, {
      TYPESAFE_API_KEY: 'ts-mcp-key',
      OPENROUTER_API_KEY: 'or-mcp-key',
      AGY_MODPACK_TEST_JUDGE: judgeServer.origin,
      AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: routeServer.origin }),
    })

    const mcp = new McpClient(env, workspace)
    try {
      // 1. initialize + notifications/initialized + ping
      const init = await mcp.request(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'e2e', version: '1.0.0' },
      })
      const initResult = init.response.result as {
        readonly serverInfo?: { readonly name?: string }
        readonly capabilities?: { readonly tools?: { readonly listChanged?: boolean } }
      }
      expect(initResult.serverInfo?.name).toBe('agy-modpack')
      expect(initResult.capabilities?.tools?.listChanged).toBe(true)

      mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      const ping = await mcp.request(2, 'ping')
      expect(ping.response.result).toEqual({})

      // 2. tools/list initially has 3 tools
      const listBefore = await mcp.request(3, 'tools/list')
      const toolsBefore = (listBefore.response.result as { readonly tools: readonly { readonly name: string }[] }).tools.map((t) => t.name)
      expect(toolsBefore).toEqual(['modpack_status', 'modpack_config', 'modpack_probe'])

      // 3. Enable features via modpack_config and verify notifications/tools/list_changed emitted
      const enableKeys: readonly [string, boolean | string][] = [
        ['key_variables', 'TYPESAFE_API_KEY,OPENROUTER_API_KEY'],
        ['ask_model', true],
        ['diagrams', true],
        ['diagram_check', true],
        ['priority_review', true],
        ['omfg', true],
        ['decision_memory', true],
      ]
      let reqId = 10
      for (const [key, value] of enableKeys) {
        const res = await mcp.request(reqId++, 'tools/call', {
          name: 'modpack_config',
          arguments: { action: 'set', key, value },
        })
        expect(res.notifications.some((n) => n.method === 'notifications/tools/list_changed')).toBe(true)
      }

      // 4. tools/list now has all 11 tools
      const listAfter = await mcp.request(reqId++, 'tools/list')
      const toolsAfter = (listAfter.response.result as { readonly tools: readonly { readonly name: string }[] }).tools.map((t) => t.name)
      expect(toolsAfter).toEqual([
        'modpack_status',
        'modpack_config',
        'modpack_probe',
        'ask_model',
        'check_diagram',
        'review_prepare',
        'review_submit',
        'omfg_validate',
        'omfg_save',
        'decisions_list',
        'decisions_delete',
      ])

      const callTool = async (name: string, args: Record<string, unknown>): Promise<{ readonly isError?: boolean; readonly text: string }> => {
        const r = await mcp.request(reqId++, 'tools/call', { name, arguments: args })
        const out = r.response.result as { readonly isError?: boolean; readonly content?: readonly { readonly text: string }[] }
        return { ...(out.isError === undefined ? {} : { isError: out.isError }), text: out.content?.[0]?.text ?? '' }
      }

      // 5. modpack_status
      const statusOut = await callTool('modpack_status', {})
      expect(statusOut.text).toContain('agy-modpack status')
      expect(statusOut.text).not.toContain('or-mcp-key')

      // 6. ask_model
      const askOut = await callTool('ask_model', { prompt: 'Say hello' })
      expect(askOut.isError).toBeFalsy()
      expect(askOut.text).toContain('ok from mock openrouter')

      // 7. check_diagram (nomnoml valid & invalid)
      const diagOk = await callTool('check_diagram', { engine: 'nomnoml', source: '[Client] -> [API]' })
      expect(diagOk.isError).toBeFalsy()
      expect(diagOk.text).toContain('2 shapes, 1 edge.')

      // 8. omfg_validate + omfg_save
      const draft = JSON.stringify({
        name: 'no-console-log',
        description: 'Disallow console.log in src',
        condition: 'console\\.log\\(',
        scope: 'tool:write(*.ts)',
        body: 'Remove debug console.log calls.',
      })
      const omfgVal = await callTool('omfg_validate', { draft, workspaceRoot: workspace })
      expect(omfgVal.isError).toBeFalsy()
      expect(omfgVal.text).toContain('Valid pattern rule "no-console-log"')

      const omfgSave = await callTool('omfg_save', { draft, workspaceRoot: workspace })
      expect(omfgSave.isError).toBeFalsy()
      expect(omfgSave.text).toContain('Saved pattern rule "no-console-log"')
      const savedRuleText = await fs.readFile(path.join(workspace, '.agents', 'rules', 'no-console-log.md'), 'utf8')
      expect(savedRuleText).toContain('Remove debug console.log calls.')

      // 9. review_prepare + review_submit
      const prepOut = await callTool('review_prepare', { workspaceRoot: workspace })
      expect(prepOut.isError).toBeFalsy()
      const prepJson = JSON.parse(prepOut.text) as { readonly runId: string; readonly shareCount: number }
      expect(prepJson.shareCount).toBe(1)

      const submitRefused = await callTool('review_submit', {
        runId: prepJson.runId,
        shareIndex: 0,
        overall_correctness: 'patch is incorrect',
        explanation: 'Subtraction introduced a bug.',
        confidence: 0.95,
        findings: [
          {
            title: 'Wrong arithmetic operator',
            body: 'add() subtracts instead of adding.',
            priority: 'P1',
            confidence: 0.95,
            file_path: 'src.ts',
            line_start: 2,
            line_end: 2,
          },
        ],
      })
      expect(submitRefused.isError).toBe(true)
      expect(submitRefused.text).toContain('overall_correctness')

      const submitOut = await callTool('review_submit', {
        runId: prepJson.runId,
        shareIndex: 0,
        overall_correctness: 'incorrect',
        explanation: 'Subtraction introduced a bug.',
        confidence: 0.95,
        findings: [
          {
            title: 'Wrong arithmetic operator',
            body: 'add() subtracts instead of adding.',
            priority: 'P1',
            confidence: 0.95,
            file_path: 'src.ts',
            line_start: 2,
            line_end: 2,
          },
        ],
      })
      expect(submitOut.isError).toBeFalsy()
      expect(submitOut.text).toContain('Wrong arithmetic operator')

      // 10. decisions_list + decisions_delete
      const decList = await callTool('decisions_list', { workspaceRoot: workspace })
      expect(decList.isError).toBeFalsy()
      expect(decList.text).toContain(decisionHex)

      const decDel = await callTool('decisions_delete', { id: decisionHex, workspaceRoot: workspace })
      expect(decDel.isError).toBeFalsy()
      expect(decDel.text).toContain(`Deleted decision ${decisionHex}`)

      // 11. modpack_probe (confirm=false -> 0 HTTP calls; confirm=true -> calls mock route)
      const countBeforeProbe = routeServer.requests.length
      const probeUnconfirmed = await callTool('modpack_probe', { confirm: false })
      expect(probeUnconfirmed.text).toContain('Confirmation required')
      expect(routeServer.requests.length).toBe(countBeforeProbe)

      const probeConfirmed = await callTool('modpack_probe', { confirm: true })
      expect(probeConfirmed.text).toContain('Probe: one call to each judge and provider in use')
      expect(probeConfirmed.text).toContain('ok in')
      expect(routeServer.requests.length).toBeGreaterThan(countBeforeProbe)
    } finally {
      await mcp.close()
    }
  })
})

describe('CLI Subprocess E2E', () => {
  test('node dist/cli.mjs handles status, config set/get/reset, probe, probe --confirm, and invalid args', async () => {
    const root = await makeTempDir()
    const homeDir = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(dataDir, { recursive: true })

    const routeServer = startMockServer(() => providerMessagesJson('ok'))
    const env = cleanEnv(homeDir, dataDir, {
      OPENROUTER_API_KEY: 'or-cli-secret-999',
      AGY_MODPACK_TEST_ROUTES: JSON.stringify({ openrouter: routeServer.origin }),
    })

    // status
    const status0 = await runNode(DIST_CLI, ['status'], { cwd: root, env })
    expect(status0.exitCode).toBe(0)
    expect(status0.stdout).toContain('agy-modpack status')

    // config set
    const setKeyVars = await runNode(DIST_CLI, ['config', 'set', 'key_variables', 'OPENROUTER_API_KEY'], { cwd: root, env })
    expect(setKeyVars.exitCode).toBe(0)
    const setAsk = await runNode(DIST_CLI, ['config', 'set', 'ask_model', 'true'], { cwd: root, env })
    expect(setAsk.exitCode).toBe(0)
    expect(setAsk.stdout).toContain('Updated ask_model = true')

    // config get (single key + all keys)
    const getOne = await runNode(DIST_CLI, ['config', 'get', 'ask_model'], { cwd: root, env })
    expect(getOne.exitCode).toBe(0)
    expect(getOne.stdout).toContain('ask_model = true')

    const getAll = await runNode(DIST_CLI, ['config', 'get'], { cwd: root, env })
    expect(getAll.exitCode).toBe(0)
    expect(getAll.stdout).toContain('agy-modpack config')

    // probe without --confirm makes 0 HTTP calls
    const probeDry = await runNode(DIST_CLI, ['probe'], { cwd: root, env })
    expect(probeDry.exitCode).toBe(0)
    expect(probeDry.stdout).toContain('Confirmation required')
    expect(routeServer.requests).toHaveLength(0)

    // probe --confirm calls mock route
    const probeLive = await runNode(DIST_CLI, ['probe', '--confirm'], { cwd: root, env })
    expect(probeLive.exitCode).toBe(0)
    expect(probeLive.stdout).toContain('OpenRouter')
    expect(probeLive.stdout).toContain('ok in')
    expect(routeServer.requests.length).toBeGreaterThanOrEqual(1)

    // config reset single key & all
    const resetOne = await runNode(DIST_CLI, ['config', 'reset', 'ask_model'], { cwd: root, env })
    expect(resetOne.exitCode).toBe(0)
    expect(resetOne.stdout).toContain('Reset ask_model to default.')

    const resetAll = await runNode(DIST_CLI, ['config', 'reset'], { cwd: root, env })
    expect(resetAll.exitCode).toBe(0)
    expect(resetAll.stdout).toContain('Reset all config options to defaults')

    // invalid args -> exit 1
    const badCmd = await runNode(DIST_CLI, ['bogus'], { cwd: root, env })
    expect(badCmd.exitCode).toBe(1)
    const badConfigSub = await runNode(DIST_CLI, ['config', 'bogus'], { cwd: root, env })
    expect(badConfigSub.exitCode).toBe(1)
  })
})
