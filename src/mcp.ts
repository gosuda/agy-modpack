import { createInterface } from 'node:readline'
import * as v from '../vendor/valibot/index.mjs'
import { CONFIG_KEYS } from './core/config'
import { PLUGIN, VERSION } from './core/features'
import { NODE_HOST } from './core/host'
import { PROCESS_ENV } from './core/key-variable'
import { loopbackRouteOverrides } from './core/routes'
import { executeConfigAction, formatStatus, runProbe } from './core/status'
import { resolveDataDir } from './core/store'
import { askModelToolSpec, handleAskModelTool, type McpToolSpec } from './features/ask-model'
import { handleCheckDiagramTool } from './features/diagram-check'
import { DESCRIPTION as DIAGRAM_CHECK_DESC, INPUT_SCHEMA as DIAGRAM_CHECK_SCHEMA } from './features/diagram-check.lib'
import { deleteDecisionById, listDecisions } from './features/decision-memory'
import { saveOmfgRule, validateOmfgDraft } from './features/omfg'
import { prepareReview, submitReview } from './features/priority-review'
import { FINDING_PROPERTIES, MAX_FINDINGS } from './features/priority-review.lib'
import { createFeatureContext, type FeatureContext } from './features/shared'

const RpcRequest = v.looseObject({
  jsonrpc: v.optional(v.string()),
  id: v.optional(v.union([v.string(), v.number(), v.null()])),
  method: v.string(),
  params: v.optional(v.unknown()),
})

const CallToolParams = v.object({
  name: v.string(),
  arguments: v.optional(v.unknown()),
})

const ConfigToolArgs = v.object({
  action: v.picklist(['get', 'set', 'reset']),
  key: v.optional(v.string()),
  value: v.optional(v.union([v.boolean(), v.number(), v.string()])),
})

const ProbeToolArgs = v.object({
  confirm: v.optional(v.boolean()),
})

const WorkspaceArgs = v.looseObject({
  workspaceRoot: v.optional(v.string()),
})

const DeleteDecisionArgs = v.object({
  id: v.string(),
  workspaceRoot: v.optional(v.string()),
})

function writeJsonRpc(message: unknown): void {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function replyResult(id: string | number | null, result: unknown): void {
  writeJsonRpc({ jsonrpc: '2.0', id, result })
}

function replyError(id: string | number | null, code: number, message: string): void {
  writeJsonRpc({ jsonrpc: '2.0', id, error: { code, message } })
}

function notifyToolsListChanged(): void {
  writeJsonRpc({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
}

function toolTextResult(text: string, isError: boolean = false): {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly isError?: boolean
} {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }
}

function buildToolList(ctx: FeatureContext): readonly McpToolSpec[] {
  const cfg = ctx.config
  const tools: McpToolSpec[] = [
    {
      name: 'modpack_status',
      description: 'Show agy-modpack feature flags, key variable approvals, route readiness, receipts, and config issues without exposing secret values.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'modpack_config',
      description: 'Read, update, or reset agy-modpack configuration values in persistent plugin data.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'reset'], description: 'Operation to perform.' },
          key: { type: 'string', description: `Config key (one of ${CONFIG_KEYS.length} documented keys).` },
          value: { type: ['boolean', 'number', 'string'], description: 'New value when action is set.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    {
      name: 'modpack_probe',
      description: 'Send one live connection check request to each active judge and provider route. Requires confirm=true because calls incur usage.',
      inputSchema: {
        type: 'object',
        properties: {
          confirm: { type: 'boolean', description: 'Set true only after explicit confirmation to send live check requests.' },
        },
        additionalProperties: false,
      },
    },
  ]

  if (cfg.ask_model.enabled) tools.push(askModelToolSpec(ctx))
  if (cfg.diagram_check.enabled) {
    tools.push({ name: 'check_diagram', description: DIAGRAM_CHECK_DESC, inputSchema: DIAGRAM_CHECK_SCHEMA })
  }
  if (cfg.priority_review.enabled) {
    tools.push(
      {
        name: 'review_prepare',
        description: 'Prepare a sharded priority diff review across repository changes for parallel reviewer subagents.',
        inputSchema: {
          type: 'object',
          properties: {
            base: { type: 'string', description: 'Optional git base ref (commit, tag, or branch). Defaults to working tree vs HEAD.' },
            workspaceRoot: { type: 'string', description: 'Optional repository path override.' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'review_submit',
        description: 'Submit one reviewer share for an active priority review run and receive the merged P0-P3 report once all shares arrive.',
        inputSchema: {
          type: 'object',
          properties: {
            runId: { type: 'string', description: 'Run identifier returned by review_prepare.' },
            shareIndex: { type: 'integer', minimum: 0, description: 'Zero-based share index assigned to this reviewer.' },
            overall_correctness: { type: 'string', enum: ['correct', 'incorrect'], description: '"correct" when no bug or blocker was found, else "incorrect".' },
            explanation: { type: 'string' },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            findings: {
              type: 'array',
              maxItems: MAX_FINDINGS,
              items: {
                type: 'object',
                properties: FINDING_PROPERTIES,
                required: ['title', 'body', 'priority', 'confidence', 'file_path', 'line_start', 'line_end'],
                additionalProperties: false,
              },
            },
          },
          required: ['runId', 'shareIndex', 'overall_correctness', 'explanation', 'confidence', 'findings'],
          additionalProperties: false,
        },
      },
    )
  }
  if (cfg.omfg.enabled) {
    tools.push(
      {
        name: 'omfg_validate',
        description: 'Validate a draft JSON rule against RE2 regex compilation and stream/judged rule frontmatter limits.',
        inputSchema: {
          type: 'object',
          properties: {
            draft: { type: 'string', description: 'JSON rule draft object (or fenced JSON).' },
            workspaceRoot: { type: 'string', description: 'Optional workspace root.' },
          },
          required: ['draft'],
          additionalProperties: false,
        },
      },
      {
        name: 'omfg_save',
        description: 'Validate and save a permanent markdown rule file into the configured omfg_rule_dir.',
        inputSchema: {
          type: 'object',
          properties: {
            draft: { type: 'string', description: 'JSON rule draft object (or fenced JSON).' },
            overwrite: { type: 'boolean', description: 'Overwrite if rule filename already exists.' },
            workspaceRoot: { type: 'string', description: 'Optional workspace root.' },
          },
          required: ['draft'],
          additionalProperties: false,
        },
      },
    )
  }
  if (cfg.decision_memory.enabled) {
    tools.push(
      {
        name: 'decisions_list',
        description: `List persisted project decisions and pending consolidation queue status (minimum priority context for sessions).`,
        inputSchema: {
          type: 'object',
          properties: {
            workspaceRoot: { type: 'string', description: 'Optional project root.' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'decisions_delete',
        description: 'Delete one saved project decision by its 6-hex id from decisions_list.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '6-hex decision identifier.' },
            workspaceRoot: { type: 'string', description: 'Optional project root.' },
          },
          required: ['id'],
          additionalProperties: false,
        },
      },
    )
  }

  return tools
}

function workspaceFromArgs(args: unknown): string {
  const parsed = v.safeParse(WorkspaceArgs, args)
  if (parsed.success && parsed.output.workspaceRoot !== undefined && parsed.output.workspaceRoot.trim() !== '') {
    return parsed.output.workspaceRoot.trim()
  }
  return PROCESS_ENV.get('AGY_WORKSPACE_ROOT')?.trim() || process.cwd()
}

async function handleToolCall(name: string, args: unknown, dataDir: string): Promise<ReturnType<typeof toolTextResult>> {
  if (name === 'modpack_status') {
    return toolTextResult(await formatStatus(dataDir, PROCESS_ENV))
  }
  if (name === 'modpack_config') {
    const parsed = v.safeParse(ConfigToolArgs, args)
    if (!parsed.success) {
      return toolTextResult('modpack_config: ' + parsed.issues.map((issue) => issue.message).join('; '), true)
    }
    const res = await executeConfigAction(dataDir, parsed.output.action, parsed.output.key, parsed.output.value)
    if (res.changed) notifyToolsListChanged()
    return toolTextResult(res.text, res.isError)
  }
  if (name === 'modpack_probe') {
    const parsed = v.safeParse(ProbeToolArgs, args ?? {})
    if (!parsed.success) {
      return toolTextResult('modpack_probe: ' + parsed.issues.map((issue) => issue.message).join('; '), true)
    }
    const text = await runProbe(
      dataDir,
      { http: NODE_HOST.http, clock: { now: NODE_HOST.clock.now }, env: PROCESS_ENV },
      parsed.output.confirm === true,
      loopbackRouteOverrides(PROCESS_ENV),
    )
    return toolTextResult(text)
  }

  const ctx = await createFeatureContext({
    dataDir,
    workspaceRoot: workspaceFromArgs(args),
    envSource: PROCESS_ENV,
  })

  switch (name) {
    case 'ask_model': {
      const res = await handleAskModelTool(ctx, args)
      await ctx.flushReceipts()
      return toolTextResult(res.text, res.isError)
    }
    case 'check_diagram': {
      if (!ctx.config.diagram_check.enabled) {
        return toolTextResult('diagram_check is off. Switch diagram_check=true via modpack_config first.', true)
      }
      const res = await handleCheckDiagramTool(ctx, args)
      return toolTextResult(res.text, res.isError)
    }
    case 'review_prepare': {
      const res = await prepareReview(ctx, args)
      return toolTextResult(res.text, res.isError)
    }
    case 'review_submit': {
      const res = await submitReview(ctx, args)
      return toolTextResult(res.text, res.isError)
    }
    case 'omfg_validate': {
      const res = validateOmfgDraft(ctx, args)
      return toolTextResult(res.text, res.isError)
    }
    case 'omfg_save': {
      const res = await saveOmfgRule(ctx, args)
      return toolTextResult(res.text, res.isError)
    }
    case 'decisions_list': {
      const res = await listDecisions(ctx)
      return toolTextResult(res.text, res.isError)
    }
    case 'decisions_delete': {
      if (!ctx.config.decision_memory.enabled) {
        return toolTextResult('decision_memory is off. Switch decision_memory=true via modpack_config first.', true)
      }
      const parsed = v.safeParse(DeleteDecisionArgs, args)
      if (!parsed.success) {
        return toolTextResult('decisions_delete: ' + parsed.issues.map((issue) => issue.message).join('; '), true)
      }
      const res = await deleteDecisionById(ctx, parsed.output.id)
      return toolTextResult(res.text, res.isError)
    }
    default:
      return toolTextResult(`Unknown tool ${JSON.stringify(name)}`, true)
  }
}

async function handleLine(line: string, dataDir: string): Promise<void> {
  const trimmed = line.trim()
  if (trimmed === '') return
  let json: unknown
  try {
    json = JSON.parse(trimmed)
  } catch {
    replyError(null, -32700, 'Parse error')
    return
  }

  const parsed = v.safeParse(RpcRequest, json)
  if (!parsed.success) {
    replyError(null, -32600, 'Invalid Request')
    return
  }
  const req = parsed.output
  const id = req.id === undefined ? null : req.id
  const hasId = req.id !== undefined

  if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
    return
  }
  if (!hasId) return

  if (req.method === 'initialize') {
    const proto =
      typeof req.params === 'object' &&
      req.params !== null &&
      'protocolVersion' in req.params &&
      typeof Reflect.get(req.params, 'protocolVersion') === 'string'
        ? String(Reflect.get(req.params, 'protocolVersion'))
        : '2024-11-05'
    replyResult(id, {
      protocolVersion: proto,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: PLUGIN, version: VERSION },
    })
    return
  }
  if (req.method === 'ping') {
    replyResult(id, {})
    return
  }
  if (req.method === 'tools/list') {
    const ctx = await createFeatureContext({
      dataDir,
      workspaceRoot: PROCESS_ENV.get('AGY_WORKSPACE_ROOT')?.trim() || process.cwd(),
      envSource: PROCESS_ENV,
    })
    replyResult(id, { tools: buildToolList(ctx) })
    return
  }
  if (req.method === 'tools/call') {
    const call = v.safeParse(CallToolParams, req.params)
    if (!call.success) {
      replyError(id, -32602, 'Invalid params for tools/call')
      return
    }
    const result = await handleToolCall(call.output.name, call.output.arguments ?? {}, dataDir)
    replyResult(id, result)
    return
  }

  replyError(id, -32601, `Method not found: ${req.method}`)
}

function main(): void {
  const dataDir = resolveDataDir(process.env)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let chain = Promise.resolve()

  rl.on('line', (line: string) => {
    chain = chain
      .then(() => handleLine(line, dataDir))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`[agy-modpack mcp] ${message}\n`)
      })
  })

  rl.on('close', () => {
    void chain.finally(() => {
      process.exit(0)
    })
  })
}

main()
