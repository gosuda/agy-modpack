import * as path from 'node:path'
import { check, render } from '../core/diagram'
import type { ConfigPath } from '../core/config'
import type { ConversationState, PendingStep } from '../core/store'
import {
  computeAfterEdit,
  extractTargetPath,
  isBookkeepingPath,
  isEditTool,
  isReadTool,
  type HookToolCall,
} from '../core/tools'
import {
  addsMermaid,
  alignWide,
  closedD2Fences,
  exemptRoot,
  extractMermaidRead,
  hasUnquotedMermaid,
  isInside,
  isMarkdownFile,
  isMermaidFile,
  keepRead,
  NARROW,
  NARROW_COLUMNS,
  READ_KEPT,
  steerText,
  textWidth,
} from './diagrams.lib'
import { readTargetContent, resolvePathFromRoot, type FeatureContext } from './shared'

export type DiagramsBlockDecision = {
  readonly decision: 'deny'
  readonly reason: string
}

async function resolveRealPath(target: string, ctx: FeatureContext): Promise<string> {
  try {
    const stat = await ctx.host.fs.stat(target, { resolve: true })
    return stat.realPath ?? path.resolve(target)
  } catch {
    return path.resolve(target)
  }
}

async function isExemptTarget(
  absTarget: string,
  exemptPaths: readonly ConfigPath[],
  ctx: FeatureContext,
): Promise<boolean> {
  if (isBookkeepingPath(absTarget, ctx.artifactDir)) return true
  const realTarget = await resolveRealPath(absTarget, ctx)
  const home = ctx.envSource.get('HOME')
  for (const entry of exemptPaths) {
    const root = exemptRoot(entry, home, ctx.workspaceRoot)
    if (root === null) continue
    const realRoot = await resolveRealPath(root, ctx)
    if (isInside(realTarget, realRoot) || isInside(path.resolve(absTarget), path.resolve(root))) {
      return true
    }
  }
  return false
}

export function sessionDiagramsSteering(ctx: FeatureContext): PendingStep | null {
  if (!ctx.config.diagrams.enabled) return null
  const cfg = ctx.config.diagrams
  ctx.note('diagrams', `${cfg.engine} (${cfg.mermaidPolicy})`)
  return {
    systemMessage: steerText(cfg.engine, cfg.mermaidPolicy, ctx.config.diagram_check.enabled),
  }
}

export async function preToolDiagrams(
  ctx: FeatureContext,
  call: HookToolCall,
): Promise<DiagramsBlockDecision | null> {
  if (!ctx.config.diagrams.enabled || ctx.config.diagrams.mermaidPolicy !== 'block' || !isEditTool(call.name)) {
    return null
  }
  const rawPath = extractTargetPath(call.args)
  if (rawPath === null) return null
  const absTarget = resolvePathFromRoot(rawPath, ctx.workspaceRoot)
  if (await isExemptTarget(absTarget, ctx.config.diagrams.mermaidExemptPaths, ctx)) return null

  const engine = ctx.config.diagrams.engine
  if (isMermaidFile(rawPath)) {
    ctx.note('diagrams', `refused Mermaid file write (${rawPath})`)
    return {
      decision: 'deny',
      reason: `Refused by Diagrams: policy is "block", so new Mermaid files (${rawPath}) are not allowed outside exempt paths. Write a .${engine} diagram instead.`,
    }
  }
  if (!isMarkdownFile(rawPath)) return null

  const before = (await readTargetContent(absTarget, ctx.host)) ?? ''
  const after = computeAfterEdit(before, call)
  if (after.kind !== 'known' || !addsMermaid(before, after.content)) return null

  ctx.note('diagrams', `refused adding Mermaid fence in ${rawPath}`)
  return {
    decision: 'deny',
    reason: `Refused by Diagrams: this ${call.name} adds a Mermaid diagram to ${rawPath}. Use fenced \`\`\`${engine} instead (outside exempt paths).`,
  }
}

export async function postToolDiagrams(
  ctx: FeatureContext,
  call: HookToolCall,
  state: ConversationState,
): Promise<void> {
  if (!ctx.config.diagrams.enabled || !isReadTool(call.name)) return
  const rawPath = extractTargetPath(call.args)
  if (rawPath === null || (!isMermaidFile(rawPath) && !isMarkdownFile(rawPath))) return
  const absTarget = resolvePathFromRoot(rawPath, ctx.workspaceRoot)
  const content = await readTargetContent(absTarget, ctx.host, READ_KEPT)
  if (content === null) return
  const extracted = extractMermaidRead(rawPath, content)
  if (extracted === '') return
  const kept = keepRead(state.diagramReadMermaid, extracted)
  state.diagramReadMermaid = kept.text
}

export type DiagramsProseResult = {
  readonly steps: readonly PendingStep[]
  readonly forceContinue: boolean
}

export async function postInvocationDiagrams(
  ctx: FeatureContext,
  assistantTexts: readonly string[],
  state: ConversationState,
): Promise<DiagramsProseResult> {
  if (!ctx.config.diagrams.enabled || assistantTexts.length === 0) {
    return { steps: [], forceContinue: false }
  }
  const combined = assistantTexts.join('\n\n')
  const steps: PendingStep[] = []
  let forceContinue = false

  if (hasUnquotedMermaid(combined, state.diagramReadMermaid) && state.diagramRedrawState !== 'asked') {
    state.diagramRedrawState = 'asked'
    const engine = ctx.config.diagrams.engine
    const message = `Diagrams: your last reply included an unquoted Mermaid block. Redraw it using \`\`\`${engine}\`\`\` instead.\n${NARROW}`
    ctx.note('diagrams', `asked redraw as ${engine}`)
    steps.push({ systemMessage: message, userMarkdown: `Diagrams: asked to redraw Mermaid diagram as \`${engine}\`.` })
    forceContinue = true
  }

  for (const fenceSource of closedD2Fences(combined)) {
    const checked = await check(ctx.diagramHost, 'd2', fenceSource)
    if (checked.kind !== 'checked' || checked.errors.length > 0) continue
    const rendered = await render(ctx.diagramHost, 'd2', fenceSource, 'text', {
      layout: ctx.config.diagrams.d2Layout,
      theme: ctx.config.diagrams.d2Theme,
    })
    if (rendered.kind === 'text') {
      const aligned = alignWide(rendered.text)
      const width = textWidth(aligned)
      if (width > NARROW_COLUMNS) {
        steps.push({
          systemMessage: `Diagrams: D2 diagram width is ${width} columns (over ${NARROW_COLUMNS}). ${NARROW}`,
          userMarkdown: `Diagrams: D2 block rendered (${width} cols, over ${NARROW_COLUMNS} col recommendation).`,
        })
      }
    }
  }

  return { steps, forceContinue }
}
