import { check, render } from '../core/diagram'
import { computeAfterEdit, extractTargetPath, isBookkeepingPath, isEditTool, type HookToolCall } from '../core/tools'
import { textWidth, alignWide } from './diagrams.lib'
import { engineOf, readInput, refusal, report, verdict } from './diagram-check.lib'
import { readTargetContent, resolvePathFromRoot, type FeatureContext } from './shared'

export type DiagramBlockDecision = {
  readonly decision: 'deny'
  readonly reason: string
}

export async function preToolDiagramCheck(
  ctx: FeatureContext,
  call: HookToolCall,
): Promise<DiagramBlockDecision | null> {
  const cfg = ctx.config.diagram_check
  if (!cfg.enabled || !cfg.checkWrittenFiles || !isEditTool(call.name)) return null
  const rawPath = extractTargetPath(call.args)
  if (rawPath === null) return null
  const engine = engineOf(rawPath)
  if (engine === null) return null

  const absPath = resolvePathFromRoot(rawPath, ctx.workspaceRoot)
  if (isBookkeepingPath(absPath, ctx.artifactDir)) return null

  const current = await readTargetContent(absPath, ctx.host)
  const after = computeAfterEdit(current, call)
  if (after.kind !== 'known') return null

  const checked = await check(ctx.diagramHost, engine, after.content)
  const outcome = verdict(checked)
  switch (outcome.kind) {
    case 'pass':
      ctx.note('diagram_check', `${engine} ok (${rawPath})`)
      return null
    case 'unchecked':
      ctx.note('diagram_check', outcome.reason)
      return null
    case 'refuse':
      ctx.note('diagram_check', `refused ${engine} (${outcome.errors.length} errors)`)
      return { decision: 'deny', reason: refusal(engine, call.name, rawPath, outcome.errors) }
  }
}

export type CheckDiagramToolResult = {
  readonly isError: boolean
  readonly text: string
}

export async function handleCheckDiagramTool(
  ctx: FeatureContext,
  args: unknown,
): Promise<CheckDiagramToolResult> {
  const parsed = readInput(args)
  if (parsed.kind === 'refused') {
    return { isError: true, text: parsed.reason }
  }
  const checked = await check(ctx.diagramHost, parsed.engine, parsed.source)
  let width: number | null = null
  if (parsed.engine === 'd2' && checked.kind === 'checked' && checked.errors.length === 0) {
    const rendered = await render(ctx.diagramHost, 'd2', parsed.source, 'text')
    if (rendered.kind === 'text') {
      width = textWidth(alignWide(rendered.text))
    }
  }
  return {
    isError: false,
    text: report(parsed.engine, checked, width),
  }
}
