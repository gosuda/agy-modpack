import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as v from '../vendor/valibot/index.mjs'
import { CONFIG_KEYS, KEY_VARIABLES, OPTION_META, isAllOff, isSecretKey, parse, refusal } from '../src/core/config'
import { FEATURES, GROUPS, PLUGIN, SECRET_KEYS, VERSION, type ConfigKey } from '../src/core/features'

const EXPECTED_EVENTS = ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop'] as const
const EXPECTED_ENTRYPOINTS = ['hook', 'worker', 'mcp', 'cli'] as const
const EXPECTED_AGENTS = ['reviewer', 'watchdog'] as const
const EXPECTED_SKILLS = ['modpack', 'prio-review', 'omfg', 'decisions'] as const
const EXPECTED_MCP_TOOLS = [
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
] as const
const EXPECTED_CLI_SUBCOMMANDS = ['status', 'config get', 'config set', 'config reset', 'probe'] as const

type CheckRecord = {
  readonly group: string
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

const PluginManifestSchema = v.object({
  name: v.string(),
  version: v.string(),
  logo: v.string(),
  suggestedPrompts: v.array(v.string()),
})

const CommandHookSchema = v.object({
  type: v.literal('command'),
  command: v.string(),
})

const MatcherHookSchema = v.object({
  matcher: v.string(),
  hooks: v.array(CommandHookSchema),
})

const HookEntrySchema = v.union([CommandHookSchema, MatcherHookSchema])
const HooksFileSchema = v.record(v.string(), v.record(v.string(), v.array(HookEntrySchema)))

const McpServerSchema = v.object({
  command: v.string(),
  args: v.array(v.string()),
})

const McpConfigSchema = v.object({
  mcpServers: v.record(v.string(), McpServerSchema),
})

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile()
  } catch {
    return false
  }
}

async function readText(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

async function resolveRoot(): Promise<string> {
  const scriptPath = process.argv[1]
  if (scriptPath !== undefined && scriptPath.trim() !== '') {
    const candidate = path.resolve(path.dirname(scriptPath), '..')
    if (await isRegularFile(path.join(candidate, 'plugin.json'))) return candidate
  }
  return process.cwd()
}

type FrontmatterDoc = {
  readonly name: string
  readonly description: string
  readonly body: string
}

function parseMarkdownFrontmatter(
  text: string,
): { readonly ok: true; readonly doc: FrontmatterDoc } | { readonly ok: false; readonly reason: string } {
  const lines = text.replace(/^\u{FEFF}/u, '').replace(/\r\n?/g, '\n').split('\n')
  if ((lines[0] ?? '').trim() !== '---') return { ok: false, reason: 'missing opening --- frontmatter' }
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (close < 0) return { ok: false, reason: 'missing closing --- frontmatter' }

  const fields = new Map<string, string>()
  for (const line of lines.slice(1, close)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const sep = line.indexOf(':')
    if (sep <= 0) return { ok: false, reason: `invalid frontmatter line: ${line}` }
    const key = line.slice(0, sep).trim()
    let val = line.slice(sep + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    fields.set(key, val)
  }
  const name = fields.get('name') ?? ''
  const description = fields.get('description') ?? ''
  const body = lines.slice(close + 1).join('\n').trim()
  return { ok: true, doc: { name, description, body } }
}

function extractMcpToolReferences(markdown: string): readonly string[] {
  const configSet = new Set<string>(CONFIG_KEYS)
  const found = new Set<string>()
  const matches = markdown.matchAll(/`([a-z][a-z0-9_]*)`/g)
  for (const match of matches) {
    const token = match[1]
    if (token === undefined) continue
    if (token !== 'ask_model' && configSet.has(token)) continue
    if (
      token.startsWith('modpack_') ||
      token.startsWith('review_') ||
      token.startsWith('omfg_') ||
      token.startsWith('decisions_') ||
      token === 'ask_model' ||
      token === 'check_diagram'
    ) {
      found.add(token)
    }
  }
  return [...found]
}

async function checkManifest(root: string, record: (name: string, ok: boolean, detail: string) => void): Promise<void> {
  const manifestPath = path.join(root, 'plugin.json')
  const raw = await readText(manifestPath)
  if (raw === null) {
    record('plugin.json exists', false, 'could not read plugin.json')
    return
  }
  const parsedJson = parseJson(raw)
  if (!parsedJson.ok) {
    record('plugin.json valid JSON', false, parsedJson.reason)
    return
  }
  const parsed = v.safeParse(PluginManifestSchema, parsedJson.value)
  if (!parsed.success) {
    record('plugin.json schema', false, parsed.issues.map((issue) => issue.message).join('; '))
    return
  }
  const manifest = parsed.output
  record('plugin.json name === PLUGIN', manifest.name === PLUGIN, `expected ${PLUGIN}, got ${manifest.name}`)
  record('plugin.json version === VERSION', manifest.version === VERSION, `expected ${VERSION}, got ${manifest.version}`)

  const logoPath = path.join(root, manifest.logo)
  record('plugin.json logo exists', manifest.logo.trim() !== '' && (await isRegularFile(logoPath)), manifest.logo)

  if (manifest.suggestedPrompts.length === 0) {
    record('plugin.json suggestedPrompts non-empty', false, 'suggestedPrompts is empty')
  } else {
    for (const prompt of manifest.suggestedPrompts) {
      const trimmed = prompt.trim()
      const skillToken = trimmed.startsWith('/') ? trimmed.slice(1).split(/\s+/)[0] ?? '' : ''
      const skillPath = path.join(root, 'skills', skillToken, 'SKILL.md')
      const exists = skillToken !== '' && (await isRegularFile(skillPath))
      record(`suggestedPrompt "${prompt}" maps to skill`, exists, `skills/${skillToken}/SKILL.md`)
    }
  }
}

function checkFeaturesAndConfig(record: (name: string, ok: boolean, detail: string) => void): void {
  const ids = FEATURES.map((feature) => feature.id)
  const uniqueIds = new Set(ids)
  record('FEATURES count === 14 and unique', FEATURES.length === 14 && uniqueIds.size === 14, `count=${FEATURES.length}, unique=${uniqueIds.size}`)
  record('CONFIG_KEYS count === 52', CONFIG_KEYS.length === 52, `count=${CONFIG_KEYS.length}`)
  record('OPTION_META count === 52', OPTION_META.length === 52, `count=${OPTION_META.length}`)
  record('SECRET_KEYS count === 6', SECRET_KEYS.length === 6, `count=${SECRET_KEYS.length}`)

  const expectedOrder: ConfigKey[] = []
  const seenGroups = new Set<string>()
  for (const feature of FEATURES) {
    expectedOrder.push(feature.id, ...feature.settings)
    for (const group of feature.groups) {
      if (seenGroups.has(group)) continue
      seenGroups.add(group)
      expectedOrder.push(...GROUPS[group].settings)
    }
  }
  const metaKeys = OPTION_META.map((item) => item.key)
  const exactMetaOrder =
    metaKeys.length === CONFIG_KEYS.length &&
    metaKeys.length === expectedOrder.length &&
    metaKeys.every((key, index) => key === CONFIG_KEYS[index] && key === expectedOrder[index])
  record('OPTION_META matches CONFIG_KEYS and FEATURES/GROUPS order', exactMetaOrder, `${metaKeys.length} keys checked`)

  const featureDefaultsOk = FEATURES.every((feature) => {
    const meta = OPTION_META.find((item) => item.key === feature.id)
    return meta !== undefined && meta.type === 'boolean' && meta.default === false
  })
  record('all 14 FeatureIds default to boolean false', featureDefaultsOk, 'verified across OPTION_META')

  const emptyParse = parse({})
  record('isAllOff(parse({}).config) === true and 0 issues', isAllOff(emptyParse.config) && emptyParse.issues.length === 0, `issues=${emptyParse.issues.length}`)

  const metaFailures: string[] = []
  for (const meta of OPTION_META) {
    const defRefusal = refusal({}, meta.key, meta.default)
    if (defRefusal !== undefined) {
      metaFailures.push(`${meta.key} default refused: ${defRefusal}`)
    }
    if (meta.options !== undefined) {
      if (!meta.options.includes(String(meta.default))) {
        metaFailures.push(`${meta.key} default ${String(meta.default)} not in options`)
      }
      for (const opt of meta.options) {
        const optRefusal = refusal({}, meta.key, opt)
        if (optRefusal !== undefined) {
          metaFailures.push(`${meta.key} option ${opt} refused: ${optRefusal}`)
        }
      }
      const badRefusal = refusal({}, meta.key, '__not_an_option__')
      if (badRefusal === undefined) {
        metaFailures.push(`${meta.key} accepted __not_an_option__`)
      }
    }
  }
  record('OPTION_META defaults & options satisfy refusal()', metaFailures.length === 0, metaFailures.join('; ') || 'all 52 items ok')

  const diagramRefusal = refusal({}, 'diagram_check', true)
  record("refusal({}, 'diagram_check', true) === 'needs Diagrams on'", diagramRefusal === 'needs Diagrams on', `got ${String(diagramRefusal)}`)

  const secretFailures: string[] = []
  for (const key of SECRET_KEYS) {
    if (!Object.hasOwn(KEY_VARIABLES, key) || KEY_VARIABLES[key].trim() === '') {
      secretFailures.push(`${key} missing KEY_VARIABLES entry`)
    }
    if (!isSecretKey(key)) {
      secretFailures.push(`isSecretKey(${key}) === false`)
    }
    if (refusal({}, key, 'secret-value') === undefined) {
      secretFailures.push(`refusal(${key}) returned undefined`)
    }
  }
  record('SECRET_KEYS map to KEY_VARIABLES and are refused', secretFailures.length === 0, secretFailures.join('; ') || 'all 6 secret keys ok')

  const allOnInput = Object.fromEntries(FEATURES.map((feature) => [feature.id, true]))
  const allOnParsed = parse(allOnInput)
  const allOnOk = allOnParsed.issues.length === 0 && FEATURES.every((feature) => allOnParsed.config[feature.id].enabled)
  record('parse with all 14 features enabled turns all 14 on with 0 issues', allOnOk, `issues=${allOnParsed.issues.length}`)

  const depOffParsed = parse({ diagram_check: true })
  record('parse({ diagram_check: true }) keeps diagram_check disabled without diagrams', depOffParsed.config.diagram_check.enabled === false, `enabled=${String(depOffParsed.config.diagram_check.enabled)}`)
}

async function checkHooks(root: string, record: (name: string, ok: boolean, detail: string) => void): Promise<void> {
  const hooksText = await readText(path.join(root, 'hooks.json'))
  const hookTsText = await readText(path.join(root, 'src', 'hook.ts'))
  if (hooksText === null || hookTsText === null) {
    record('hooks.json and src/hook.ts readable', false, 'missing hooks.json or src/hook.ts')
    return
  }
  const jsonRes = parseJson(hooksText)
  if (!jsonRes.ok) {
    record('hooks.json valid JSON', false, jsonRes.reason)
    return
  }
  const parsed = v.safeParse(HooksFileSchema, jsonRes.value)
  if (!parsed.success) {
    record('hooks.json schema', false, parsed.issues.map((issue) => issue.message).join('; '))
    return
  }
  const topKeys = Object.keys(parsed.output)
  const eventsMap = parsed.output[PLUGIN]
  record('hooks.json top-level key === PLUGIN', topKeys.length === 1 && eventsMap !== undefined, `keys=${topKeys.join(',')}`)
  if (eventsMap === undefined) return

  const presentEvents = Object.keys(eventsMap)
  const hasExactEvents =
    presentEvents.length === EXPECTED_EVENTS.length && EXPECTED_EVENTS.every((event) => Object.hasOwn(eventsMap, event))
  record('hooks.json defines exact 6 events', hasExactEvents, presentEvents.join(', '))

  const hookCases = new Set<string>()
  for (const match of hookTsText.matchAll(/\bcase\s+'([A-Za-z0-9_]+)'\s*:/g)) {
    const name = match[1]
    if (name !== undefined) hookCases.add(name)
  }

  for (const event of EXPECTED_EVENTS) {
    const entries = eventsMap[event]
    if (entries === undefined || entries.length === 0) {
      record(`hooks.json ${event} commands`, false, 'missing or empty hook array')
      continue
    }
    const commands: string[] = []
    for (const entry of entries) {
      if ('command' in entry) {
        commands.push(entry.command)
      } else {
        for (const inner of entry.hooks) commands.push(inner.command)
      }
    }
    const expectedCmd = `node ./dist/hook.mjs ${event}`
    const commandsOk = commands.length > 0 && commands.every((cmd) => cmd === expectedCmd)
    const inHookTs = hookCases.has(event)
    record(`hooks.json ${event} matches src/hook.ts`, commandsOk && inHookTs, `commands=${commands.join('; ')}, inHookTs=${String(inHookTs)}`)
  }
}

async function checkMcpAndBuild(root: string, record: (name: string, ok: boolean, detail: string) => void): Promise<void> {
  const mcpRaw = await readText(path.join(root, 'mcp_config.json'))
  if (mcpRaw === null) {
    record('mcp_config.json exists', false, 'missing mcp_config.json')
  } else {
    const jsonRes = parseJson(mcpRaw)
    if (!jsonRes.ok) {
      record('mcp_config.json valid JSON', false, jsonRes.reason)
    } else {
      const parsed = v.safeParse(McpConfigSchema, jsonRes.value)
      if (!parsed.success) {
        record('mcp_config.json schema', false, parsed.issues.map((issue) => issue.message).join('; '))
      } else {
        const server = parsed.output.mcpServers[PLUGIN]
        const ok =
          server !== undefined &&
          server.command === 'node' &&
          server.args.includes('${PLUGIN_ROOT}/dist/mcp.mjs')
        record('mcp_config.json mcpServers[PLUGIN] valid', ok, server === undefined ? 'missing server entry' : `${server.command} ${server.args.join(' ')}`)
      }
    }
  }

  const buildSh = await readText(path.join(root, 'scripts', 'build.sh'))
  if (buildSh === null) {
    record('scripts/build.sh exists', false, 'missing scripts/build.sh')
    return
  }
  const missingEntryInBuild: string[] = []
  const missingSrcFile: string[] = []
  for (const entry of EXPECTED_ENTRYPOINTS) {
    if (!new RegExp(`\\b${entry}\\b`).test(buildSh)) missingEntryInBuild.push(entry)
    if (!(await isRegularFile(path.join(root, 'src', `${entry}.ts`)))) missingSrcFile.push(`src/${entry}.ts`)
  }
  record(
    'scripts/build.sh and src/{hook,worker,mcp,cli}.ts present',
    missingEntryInBuild.length === 0 && missingSrcFile.length === 0,
    missingEntryInBuild.length === 0 && missingSrcFile.length === 0
      ? 'all 4 entrypoints present'
      : `build missing=[${missingEntryInBuild.join(',')}] src missing=[${missingSrcFile.join(',')}]`,
  )
}

type ComponentSpec = {
  readonly label: string
  readonly filePath: string
  readonly expectedName: string
  readonly requireMcpRefs: boolean
  readonly requiredTools: readonly string[]
}

async function checkMarkdownComponent(
  spec: ComponentSpec,
  registeredTools: ReadonlySet<string>,
  record: (name: string, ok: boolean, detail: string) => void,
): Promise<void> {
  const text = await readText(spec.filePath)
  if (text === null) {
    record(`${spec.label} exists`, false, 'missing file')
    return
  }
  const fm = parseMarkdownFrontmatter(text)
  if (!fm.ok) {
    record(`${spec.label} frontmatter`, false, fm.reason)
    return
  }
  const validMeta = fm.doc.name === spec.expectedName && fm.doc.description.length > 0 && fm.doc.body.length > 0
  record(`${spec.label} frontmatter & body`, validMeta, `name=${fm.doc.name}, bodyLen=${fm.doc.body.length}`)

  const refs = extractMcpToolReferences(fm.doc.body)
  const unknownRefs = refs.filter((tool) => !registeredTools.has(tool))
  const missingRequired = spec.requiredTools.filter((tool) => !refs.includes(tool))
  const refsOk = (!spec.requireMcpRefs || refs.length > 0) && unknownRefs.length === 0 && missingRequired.length === 0
  const details = [`refs=[${refs.join(', ')}]`]
  if (unknownRefs.length > 0) details.push(`unknown=[${unknownRefs.join(', ')}]`)
  if (missingRequired.length > 0) details.push(`missingRequired=[${missingRequired.join(', ')}]`)
  record(`${spec.label} MCP tool references valid`, refsOk, details.join(' '))
}

function sliceSection(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker)
  if (start < 0) return ''
  const end = source.indexOf(endMarker, start + startMarker.length)
  return end < 0 ? source.slice(start) : source.slice(start, end)
}

async function checkAgentsAndSkills(root: string, record: (name: string, ok: boolean, detail: string) => void): Promise<void> {
  const mcpTs = await readText(path.join(root, 'src', 'mcp.ts'))
  const askLibTs = await readText(path.join(root, 'src', 'features', 'ask-model.lib.ts'))
  if (mcpTs === null) {
    record('src/mcp.ts readable', false, 'missing src/mcp.ts')
    return
  }

  const buildListSection = sliceSection(mcpTs, 'function buildToolList(', 'async function handleToolCall(')
  const handleCallSection = sliceSection(mcpTs, 'async function handleToolCall(', 'async function handleLine(')

  const listedTools = new Set<string>()
  for (const match of buildListSection.matchAll(/name:\s*'([a-z0-9_]+)'/g)) {
    if (match[1] !== undefined) listedTools.add(match[1])
  }
  if (askLibTs !== null && buildListSection.includes('askModelToolSpec')) {
    for (const match of askLibTs.matchAll(/NAME(?:\s*:\s*string)?\s*=\s*'([a-z0-9_]+)'/g)) {
      if (match[1] !== undefined) listedTools.add(match[1])
    }
  }

  const handledTools = new Set<string>()
  for (const match of handleCallSection.matchAll(/name\s*===\s*'([a-z0-9_]+)'/g)) {
    if (match[1] !== undefined) handledTools.add(match[1])
  }
  for (const match of handleCallSection.matchAll(/\bcase\s+'([a-z0-9_]+)'\s*:/g)) {
    if (match[1] !== undefined) handledTools.add(match[1])
  }

  const missingListed = EXPECTED_MCP_TOOLS.filter((tool) => !listedTools.has(tool))
  const missingHandled = EXPECTED_MCP_TOOLS.filter((tool) => !handledTools.has(tool))
  const extraListed = [...listedTools].filter((tool) => !handledTools.has(tool))
  const extraHandled = [...handledTools].filter((tool) => !listedTools.has(tool))
  const parityOk =
    missingListed.length === 0 &&
    missingHandled.length === 0 &&
    extraListed.length === 0 &&
    extraHandled.length === 0
  const mcpDetails: string[] = []
  if (missingListed.length > 0) mcpDetails.push(`missingInList=[${missingListed.join(', ')}]`)
  if (missingHandled.length > 0) mcpDetails.push(`missingInHandle=[${missingHandled.join(', ')}]`)
  if (extraListed.length > 0) mcpDetails.push(`listOnly=[${extraListed.join(', ')}]`)
  if (extraHandled.length > 0) mcpDetails.push(`handleOnly=[${extraHandled.join(', ')}]`)
  record(
    'src/mcp.ts lists and handles all 11 MCP tools',
    parityOk,
    parityOk ? '11 tools in both buildToolList and handleToolCall' : mcpDetails.join(' '),
  )

  const registeredTools = new Set<string>([...listedTools].filter((tool) => handledTools.has(tool)))

  const components: readonly ComponentSpec[] = [
    ...EXPECTED_AGENTS.map((agent) => ({
      label: `agents/${agent}.md`,
      filePath: path.join(root, 'agents', `${agent}.md`),
      expectedName: agent,
      requireMcpRefs: false,
      requiredTools: agent === 'reviewer' ? ['review_submit'] : [],
    })),
    ...EXPECTED_SKILLS.map((skill) => ({
      label: `skills/${skill}/SKILL.md`,
      filePath: path.join(root, 'skills', skill, 'SKILL.md'),
      expectedName: skill,
      requireMcpRefs: true,
      requiredTools: [],
    })),
  ]

  for (const spec of components) {
    await checkMarkdownComponent(spec, registeredTools, record)
  }
}

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const hasCodeToken = (text: string, token: string): boolean => text.includes('`' + token + '`')
const hasWordToken = (text: string, token: string): boolean =>
  new RegExp('(?<![A-Za-z0-9_-])' + escapeRegex(token) + '(?![A-Za-z0-9_-])').test(text)

async function checkReadme(root: string, record: (name: string, ok: boolean, detail: string) => void): Promise<void> {
  const readme = await readText(path.join(root, 'README.md'))
  if (readme === null) {
    record('README.md exists', false, 'missing README.md')
    return
  }

  const missingFeatures = FEATURES.map((f) => f.id).filter((id) => !hasCodeToken(readme, id))
  record('README.md documents all 14 FeatureIds', missingFeatures.length === 0, missingFeatures.join(', ') || '14/14')

  const missingConfig = CONFIG_KEYS.filter((key) => !hasCodeToken(readme, key))
  record('README.md documents all 52 CONFIG_KEYS', missingConfig.length === 0, missingConfig.join(', ') || '52/52')

  const missingSecrets = SECRET_KEYS.filter((key) => !hasCodeToken(readme, key))
  const missingEnvVars = SECRET_KEYS.map((key) => KEY_VARIABLES[key]).filter((envVar) => !hasCodeToken(readme, envVar))
  record(
    'README.md documents all 6 SECRET_KEYS and KEY_VARIABLES',
    missingSecrets.length === 0 && missingEnvVars.length === 0,
    missingSecrets.length === 0 && missingEnvVars.length === 0 ? '6/6 keys & env vars' : `keys=[${missingSecrets.join(',')}] env=[${missingEnvVars.join(',')}]`,
  )

  const missingTools = EXPECTED_MCP_TOOLS.filter((tool) => !hasCodeToken(readme, tool))
  record('README.md documents all 11 MCP tools', missingTools.length === 0, missingTools.join(', ') || '11/11')

  const missingCli = EXPECTED_CLI_SUBCOMMANDS.filter(
    (cmd) => !new RegExp('cli\\.mjs\\s+' + escapeRegex(cmd) + '(?![A-Za-z0-9_-])').test(readme),
  )
  record('README.md documents all 5 CLI subcommands', missingCli.length === 0, missingCli.join(', ') || '5/5')

  const missingSkills = EXPECTED_SKILLS.filter(
    (skill) => !hasCodeToken(readme, '/' + skill) || !readme.includes(`skills/${skill}/SKILL.md`),
  )
  const missingAgents = EXPECTED_AGENTS.filter(
    (agent) => !hasCodeToken(readme, agent) || !readme.includes(`agents/${agent}.md`),
  )
  record(
    'README.md documents all 4 skills and 2 agents',
    missingSkills.length === 0 && missingAgents.length === 0,
    missingSkills.length === 0 && missingAgents.length === 0 ? '4 skills, 2 agents' : `skills=[${missingSkills.join(',')}] agents=[${missingAgents.join(',')}]`,
  )

  const notPortedMatch = /^##[ \t]+Not ported[ \t]*$/m.exec(readme)
  if (notPortedMatch === null) {
    record('README.md ## Not ported section', false, 'missing "## Not ported" heading')
    return
  }
  const afterHeading = readme.slice(notPortedMatch.index + notPortedMatch[0].length)
  const nextHeading = /^##[ \t]+/m.exec(afterHeading)
  const notPortedSection = nextHeading === null ? afterHeading : afterHeading.slice(0, nextHeading.index)
  const requiredNotPorted = ['subagent_routing', 'privacy', 'secret_masking'] as const
  const missingNotPorted = requiredNotPorted.filter((item) => !hasWordToken(notPortedSection, item))
  record('README.md ## Not ported covers unported features', missingNotPorted.length === 0, missingNotPorted.join(', ') || 'all 3 present')
}

async function main(): Promise<number> {
  const root = await resolveRoot()
  const checks: CheckRecord[] = []
  const record = (group: string) => (name: string, ok: boolean, detail: string): void => {
    checks.push({ group, name, ok, detail })
  }

  await checkManifest(root, record('1.Manifest'))
  checkFeaturesAndConfig(record('2.Config'))
  await checkHooks(root, record('3.Hooks'))
  await checkMcpAndBuild(root, record('4.MCP/Build'))
  await checkAgentsAndSkills(root, record('5.Agents/Skills'))
  await checkReadme(root, record('6.README'))

  let failures = 0
  for (const check of checks) {
    const tag = check.ok ? 'PASS' : 'FAIL'
    if (!check.ok) failures += 1
    process.stdout.write(`[${tag}] [${check.group}] ${check.name} (${check.detail})\n`)
  }
  process.stdout.write(`drift summary: ${checks.length - failures}/${checks.length} passed, ${failures} failed\n`)
  return failures === 0 ? 0 : 1
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    process.stderr.write(`[drift] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
