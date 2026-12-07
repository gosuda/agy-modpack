import { parse, ParseError, renderSvg, type Part } from '../../vendor/nomnoml/nomnoml.mjs'
import * as v from '../../vendor/valibot/index.mjs'
import type { ProcessHost, ProcessRunResult } from './host'
import { oneLine } from './receipts'

export type DiagramHost = {
  readonly process: ProcessHost
  readonly cwd: string
}

export type Engine = 'd2' | 'nomnoml'
export type Target = 'svg' | 'text'
export type Diagnostic = { readonly line: number; readonly column: number; readonly message: string }
export type Counts = { readonly shapes: number; readonly edges: number }
export type Unavailable = { readonly kind: 'unavailable'; readonly reason: string }

export type CheckResult =
  | { readonly kind: 'checked'; readonly errors: readonly Diagnostic[]; readonly warnings: readonly Diagnostic[]; readonly counts?: Counts }
  | Unavailable

export type RenderResult =
  | { readonly kind: 'svg'; readonly svg: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'invalid'; readonly errors: readonly Diagnostic[] }
  | Unavailable

export type RenderOptions = { readonly layout?: 'dagre' | 'elk'; readonly theme?: number }

type D2Style = { readonly layout: 'dagre' | 'elk'; readonly theme: number }

const MAX_SOURCE = 65_536
const MAX_DRAWING = 131_072
const D2_TIMEOUT_MS = 5_000
const NOMNOML_MAX_PARTS = 200

const D2 = ['d2', '--allow-local-files=false', '--bundle=false', '--watch=false', '--no-xml-tag', '--target='] as const

export async function check($: DiagramHost, engine: Engine, source: string): Promise<CheckResult> {
  try {
    if (source.length > MAX_SOURCE) return unavailable('the source is over 65,536 characters')
    switch (engine) {
      case 'd2':
        return await checkD2($, source)
      case 'nomnoml':
        return checkNomnoml(source)
      default: {
        const unknown: never = engine
        return unavailable(`no engine named ${String(unknown)}`)
      }
    }
  } catch (error) {
    return unavailable(`the check failed: ${oneLine(error)}`)
  }
}

export async function render($: DiagramHost, engine: Engine, source: string, target: Target, options: RenderOptions = {}): Promise<RenderResult> {
  try {
    if (source.length > MAX_SOURCE) return unavailable('the source is over 65,536 characters')
    const style: D2Style = { layout: options.layout ?? 'dagre', theme: options.theme ?? 0 }
    switch (target) {
      case 'svg':
        return await drawSvg($, engine, source, style)
      case 'text':
        return engine === 'd2' ? await drawD2($, source, style, 'txt') : unavailable('nomnoml has no text drawing')
      default: {
        const unknown: never = target
        return unavailable(`no target named ${String(unknown)}`)
      }
    }
  } catch (error) {
    return unavailable(`the drawing failed: ${oneLine(error)}`)
  }
}

function unavailable(reason: string): Unavailable {
  return { kind: 'unavailable', reason }
}

function position(value: number): number {
  const whole = Math.floor(value)
  return Number.isSafeInteger(whole) && whole >= 1 ? whole : 1
}

type Ran = { readonly kind: 'ran'; readonly result: ProcessRunResult } | Unavailable

async function runD2($: DiagramHost, args: readonly string[], source: string): Promise<Ran> {
  try {
    const result = await $.process.run([...D2, ...args], { stdin: source, cwd: $.cwd, timeoutMs: D2_TIMEOUT_MS })
    return { kind: 'ran', result }
  } catch (error) {
    const text = oneLine(error)
    return unavailable(text.includes('ENOENT') ? 'd2 is not on PATH: install D2 to check and draw D2 diagrams' : `d2 did not finish: ${text}`)
  }
}

const Report = v.object({
  diagnostics: v.array(
    v.object({
      severity: v.string(),
      line: v.optional(v.number(), 1),
      column: v.optional(v.number(), 1),
      message: v.string(),
    }),
  ),
})

async function checkD2($: DiagramHost, source: string): Promise<CheckResult> {
  const ran = await runD2($, ['validate', '--json', '--warn', 'overwritten-style', '--warn', 'unmatched-glob', '-'], source)
  if (ran.kind === 'unavailable') return ran
  const { exitCode, stdout, stderr } = ran.result
  if (exitCode !== 0 && exitCode !== 1) return unavailable(`d2 validate exited ${exitCode}: ${firstLine(stderr)}`)
  const report = v.safeParse(Report, parseJson(stdout))
  if (!report.success) return unavailable('d2 validate gave a report the pack cannot read')
  const errors: Diagnostic[] = []
  const warnings: Diagnostic[] = []
  for (const { severity, line, column, message } of report.output.diagnostics) {
    ;(severity === 'error' ? errors : warnings).push({ line: position(line), column: position(column), message: oneLine(message) })
  }
  const counts = errors.length === 0 ? await countD2($, source) : undefined
  return counts === undefined ? { kind: 'checked', errors, warnings } : { kind: 'checked', errors, warnings, counts }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function countD2($: DiagramHost, source: string): Promise<Counts | undefined> {
  const ran = await runD2($, ['--stdout-format', 'svg', '-', '-'], source)
  if (ran.kind === 'unavailable' || ran.result.exitCode !== 0 || ran.result.isStdoutTruncated) return undefined
  const shapes = ran.result.stdout.match(/<g class="shape"/g)?.length ?? 0
  if (shapes === 0) return undefined
  return { shapes, edges: ran.result.stdout.match(/class="connection stroke-/g)?.length ?? 0 }
}

async function drawD2($: DiagramHost, source: string, style: D2Style, format: 'svg' | 'txt'): Promise<RenderResult> {
  const ran = await runD2($, ['--layout', style.layout, '--theme', String(style.theme), '--stdout-format', format, '-', '-'], source)
  if (ran.kind === 'unavailable') return ran
  const { exitCode, stdout, stderr, isStdoutTruncated } = ran.result
  if (exitCode !== 0) {
    const errors = renderErrors(stderr)
    return errors.length > 0 ? { kind: 'invalid', errors } : unavailable(`d2 exited ${exitCode}: ${firstLine(stderr)}`)
  }
  if (stdout.trim() === '') return { kind: 'invalid', errors: [{ line: 1, column: 1, message: 'D2 drew nothing: the diagram has no shapes.' }] }
  if (isStdoutTruncated || stdout.length > MAX_DRAWING) {
    return unavailable(`the ${format === 'svg' ? 'SVG' : 'text drawing'} is over 131,072 characters`)
  }
  return format === 'svg' ? { kind: 'svg', svg: stdout } : { kind: 'text', text: stdout }
}

const RENDER_ERROR = /-:(\d+):(\d+): (.+)$/

function renderErrors(stderr: string): readonly Diagnostic[] {
  const errors: Diagnostic[] = []
  for (const line of stderr.split('\n')) {
    const found = line.startsWith('err: ') ? RENDER_ERROR.exec(line) : null
    if (found !== null) errors.push({ line: position(Number(found[1])), column: position(Number(found[2])), message: oneLine(found[3] ?? '') })
  }
  return errors
}

function firstLine(text: string): string {
  return oneLine(text.split('\n').find((line) => line.trim() !== '') ?? 'no output')
}

type Parsed = { readonly kind: 'parsed'; readonly root: Part } | { readonly kind: 'invalid'; readonly errors: readonly Diagnostic[] } | Unavailable

function parseNomnoml(source: string): Parsed {
  try {
    return { kind: 'parsed', root: parse(source).root }
  } catch (error) {
    if (!(error instanceof ParseError)) return unavailable(`nomnoml failed: ${oneLine(error)}`)
    const message = `${oneLine(error)} (nomnoml gives the line where its parser stopped, which can be past the mistake, and an unreliable column)`
    return { kind: 'invalid', errors: [{ line: position(error.line), column: position(error.column + 1), message }] }
  }
}

function checkNomnoml(source: string): CheckResult {
  const parsed = parseNomnoml(source)
  switch (parsed.kind) {
    case 'parsed':
      return { kind: 'checked', errors: [], warnings: [], counts: countParts(parsed.root) }
    case 'invalid':
      return { kind: 'checked', errors: parsed.errors, warnings: [] }
    case 'unavailable':
      return parsed
    default: {
      const unknown: never = parsed
      return unknown
    }
  }
}

function countParts(part: Part): Counts {
  let shapes = part.nodes.length
  let edges = part.assocs.length
  for (const node of part.nodes) {
    for (const inner of node.parts) {
      const counts = countParts(inner)
      shapes += counts.shapes
      edges += counts.edges
    }
  }
  return { shapes, edges }
}

function drawNomnoml(source: string): RenderResult {
  const parsed = parseNomnoml(source)
  if (parsed.kind !== 'parsed') return parsed
  const { shapes, edges } = countParts(parsed.root)
  if (shapes + edges > NOMNOML_MAX_PARTS) {
    return unavailable(`the diagram has ${shapes + edges} shapes and edges; nomnoml draws at most 200`)
  }
  const svg = renderSvg(source)
  return svg.length > MAX_DRAWING ? unavailable('the SVG is over 131,072 characters') : { kind: 'svg', svg }
}

async function drawSvg($: DiagramHost, engine: Engine, source: string, style: D2Style): Promise<RenderResult> {
  switch (engine) {
    case 'd2':
      return await drawD2($, source, style, 'svg')
    case 'nomnoml':
      return drawNomnoml(source)
    default: {
      const unknown: never = engine
      return unavailable(`no engine named ${String(unknown)}`)
    }
  }
}
