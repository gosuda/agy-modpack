import * as v from '../../vendor/valibot/index.mjs'

const PlanArgs = v.looseObject({
  plan: v.nullish(v.string()),
  Plan: v.nullish(v.string()),
  filePath: v.optional(v.string()),
  path: v.optional(v.string()),
  Path: v.optional(v.string()),
})

export type PlanSource =
  | { readonly kind: 'text'; readonly text: string; readonly path: string }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'none'; readonly reason: string }

export function planSource(args: unknown): PlanSource {
  const parsed = v.safeParse(PlanArgs, args)
  if (!parsed.success) return { kind: 'none', reason: 'the exit_plan_mode arguments were not an object' }
  const { plan, Plan, filePath, path, Path } = parsed.output
  const text = plan ?? Plan
  const targetPath = filePath ?? path ?? Path ?? ''
  if (text !== null && text !== undefined && text.trim() !== '') return { kind: 'text', text, path: targetPath }
  if (targetPath !== '') return { kind: 'file', path: targetPath }
  return { kind: 'none', reason: 'the exit_plan_mode call held no plan text' }
}

export function isPlanArtifact(realPath: string, realArtifactDir: string): boolean {
  const dir = realArtifactDir.replace(/\/+$/, '')
  return dir !== '' && realPath.endsWith('.md') && (realPath === dir || realPath.startsWith(dir + '/'))
}
