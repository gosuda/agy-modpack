import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as v from '../../vendor/valibot/index.mjs'
import { ruleFolder } from '../core/rules'
import { atomicWriteText } from '../core/store'
import { MECHANICS, readDraft, type Draft } from './omfg.lib'
import type { FeatureContext } from './shared'

export type OmfgResult = {
  readonly isError: boolean
  readonly text: string
}

const ValidateInput = v.object({
  draft: v.string('draft must be a JSON rule object string (or JSON fenced markdown)'),
})

const SaveInput = v.object({
  draft: v.string('draft must be a JSON rule object string (or JSON fenced markdown)'),
  overwrite: v.optional(v.boolean()),
})

function resolveOmfgFolder(ctx: FeatureContext): string | null {
  const cfg = ctx.config.omfg
  if (!cfg.enabled) return null
  return ruleFolder(ctx.workspaceRoot, ctx.envSource, cfg.ruleDir)
}

export function validateOmfgDraft(ctx: FeatureContext, args: unknown): OmfgResult {
  if (!ctx.config.omfg.enabled) {
    return { isError: true, text: 'omfg is off. Switch omfg=true via modpack_config first.' }
  }
  const parsed = v.safeParse(ValidateInput, args)
  if (!parsed.success) {
    return { isError: true, text: 'omfg_validate: ' + parsed.issues.map((issue) => issue.message).join('; ') }
  }
  const folder = resolveOmfgFolder(ctx)
  if (folder === null) {
    return { isError: true, text: 'omfg_validate: rule directory cannot be resolved (HOME unset?)' }
  }
  const drafted = readDraft(parsed.output.draft, folder)
  if (drafted.kind === 'refused') {
    return { isError: true, text: `Draft refused: ${drafted.reason}\n\nRule contract:\n${MECHANICS}` }
  }
  const targetFile = path.join(folder, `${drafted.name}.md`)
  return {
    isError: false,
    text: `Valid ${drafted.rule} rule "${drafted.name}" -> ${targetFile}\n\n${drafted.text}`,
  }
}

export async function saveOmfgRule(ctx: FeatureContext, args: unknown): Promise<OmfgResult> {
  if (!ctx.config.omfg.enabled) {
    return { isError: true, text: 'omfg is off. Switch omfg=true via modpack_config first.' }
  }
  const parsed = v.safeParse(SaveInput, args)
  if (!parsed.success) {
    return { isError: true, text: 'omfg_save: ' + parsed.issues.map((issue) => issue.message).join('; ') }
  }
  const folder = resolveOmfgFolder(ctx)
  if (folder === null) {
    return { isError: true, text: 'omfg_save: rule directory cannot be resolved (HOME unset?)' }
  }
  const drafted = readDraft(parsed.output.draft, folder)
  if (drafted.kind === 'refused') {
    return { isError: true, text: `Rule draft refused: ${drafted.reason}` }
  }
  return writeValidatedRule(ctx, folder, drafted, parsed.output.overwrite === true)
}

async function writeValidatedRule(
  ctx: FeatureContext,
  folder: string,
  draft: Draft,
  overwrite: boolean,
): Promise<OmfgResult> {
  const targetFile = path.join(folder, `${draft.name}.md`)
  if (!overwrite) {
    const existing = await fs.stat(targetFile).catch(() => null)
    if (existing !== null) {
      return {
        isError: true,
        text: `Rule file ${targetFile} already exists. Choose a different name or pass overwrite=true.`,
      }
    }
  }
  await atomicWriteText(targetFile, draft.text)
  ctx.ruleBook?.forget()
  ctx.note('omfg', `saved ${draft.name}.md (${draft.rule})`)
  await ctx.flushReceipts()
  return {
    isError: false,
    text: `Saved ${draft.rule} rule "${draft.name}" to ${targetFile}.\n\n${draft.text}`,
  }
}
