import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as v from '../../vendor/valibot/index.mjs'
import { atomicWriteJson, readJsonFile, reviewRunFilePath, withReviewRunLock } from '../core/store'
import {
  merge,
  nothingText,
  parseDiff,
  readArgs,
  readSubmission,
  receivedText,
  reportTextFromRun,
  reviewerCount,
  scopeOf,
  shareFiles,
  task,
  type Change,
  type PersistedReviewRun,
} from './priority-review.lib'
import type { FeatureContext } from './shared'

const RunSchema = v.object({
  runId: v.string(),
  change: v.object({
    root: v.string(),
    range: v.string(),
    snapshot: v.object({
      files: v.array(
        v.object({
          path: v.string(),
          diff: v.string(),
          added: v.number(),
          removed: v.number(),
          hunks: v.array(
            v.object({
              oldStart: v.number(),
              oldLines: v.number(),
              newStart: v.number(),
              newLines: v.number(),
            }),
          ),
        }),
      ),
      excluded: v.array(
        v.object({
          path: v.string(),
          reason: v.string(),
          added: v.number(),
          removed: v.number(),
        }),
      ),
    }),
    untracked: v.nullable(v.number()),
  }),
  sharePaths: v.array(v.array(v.string())),
  cut: v.array(v.string()),
  minPriority: v.picklist(['P0', 'P1', 'P2', 'P3']),
  submissions: v.record(
    v.string(),
    v.object({
      verdict: v.picklist(['correct', 'incorrect']),
      explanation: v.string(),
      confidence: v.number(),
      findings: v.array(
        v.object({
          title: v.string(),
          body: v.string(),
          priority: v.picklist(['P0', 'P1', 'P2', 'P3']),
          confidence: v.number(),
          path: v.string(),
          lineStart: v.number(),
          lineEnd: v.number(),
        }),
      ),
    }),
  ),
})

const PrepareInput = v.object({
  base: v.optional(v.string()),
  workspaceRoot: v.optional(v.string()),
})

const SubmitEnvelope = v.looseObject({
  runId: v.pipe(v.string('runId must be a string'), v.minLength(1)),
  shareIndex: v.pipe(v.number('shareIndex must be an integer'), v.integer(), v.minValue(0)),
})

export type PriorityReviewToolResult = {
  readonly isError: boolean
  readonly text: string
}

async function git(ctx: FeatureContext, cwd: string, args: readonly string[]): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  const res = await ctx.host.process.run(['git', '-C', cwd, ...args], { cwd, timeoutMs: 15_000 })
  return { ok: res.exitCode === 0, stdout: res.stdout, stderr: res.stderr }
}

export async function prepareReview(ctx: FeatureContext, rawArgs: unknown): Promise<PriorityReviewToolResult> {
  if (!ctx.config.priority_review.enabled) {
    return { isError: true, text: 'priority_review is off. Switch priority_review=true via modpack_config first.' }
  }
  const parsedInput = v.safeParse(PrepareInput, rawArgs ?? {})
  if (!parsedInput.success) {
    return { isError: true, text: 'review_prepare: ' + parsedInput.issues.map((issue) => issue.message).join('; ') }
  }
  const parsedArgs = readArgs(parsedInput.output.base ?? '')
  if (parsedArgs.kind === 'refused') {
    return { isError: true, text: parsedArgs.reason }
  }

  const startDir = parsedInput.output.workspaceRoot ?? ctx.workspaceRoot
  const top = await git(ctx, startDir, ['rev-parse', '--show-toplevel'])
  if (!top.ok || top.stdout.trim() === '') {
    return { isError: true, text: `review_prepare: ${startDir} is not a git repository` }
  }
  const root = top.stdout.trim()

  let diffTarget = 'HEAD'
  let rangeLabel = 'working tree against HEAD'
  if (parsedArgs.base !== null) {
    const rev = await git(ctx, root, ['rev-parse', '--verify', `${parsedArgs.base}^{commit}`])
    if (!rev.ok) {
      return { isError: true, text: `review_prepare: unknown git ref ${parsedArgs.base}` }
    }
    const mb = await git(ctx, root, ['merge-base', 'HEAD', rev.stdout.trim()])
    diffTarget = mb.ok && mb.stdout.trim() !== '' ? mb.stdout.trim() : rev.stdout.trim()
    rangeLabel = `${parsedArgs.base}...working-tree`
  } else {
    const headOk = await git(ctx, root, ['rev-parse', '--verify', 'HEAD^{commit}'])
    if (!headOk.ok) {
      return { isError: true, text: 'review_prepare: repository has no HEAD commit yet' }
    }
  }

  const diffRes = await git(ctx, root, ['diff', '--no-ext-diff', '--no-color', '-U3', diffTarget])
  if (!diffRes.ok) {
    return { isError: true, text: `review_prepare: git diff failed: ${diffRes.stderr.trim()}` }
  }
  const untrackedRes = await git(ctx, root, ['ls-files', '--others', '--exclude-standard'])
  const untracked = untrackedRes.ok
    ? untrackedRes.stdout.split('\n').filter((line) => line.trim() !== '').length
    : null

  const snapshot = parseDiff(diffRes.stdout)
  const change: Change = { root, range: rangeLabel, snapshot, untracked }
  if (snapshot.files.length === 0) {
    ctx.note('priority_review', 'nothing to review')
    await ctx.flushReceipts()
    return { isError: false, text: nothingText(change) }
  }

  const cfg = ctx.config.priority_review
  const count = reviewerCount(snapshot.files, cfg.maxReviewers)
  const shares = shareFiles(snapshot.files, count)
  const runId = randomBytes(6).toString('hex')
  const tasks = shares.map((_, index) => task(change, shares, index, runId))
  const cutSet = new Set<string>()
  for (const t of tasks) for (const file of t.cut) cutSet.add(file)

  const run: PersistedReviewRun = {
    runId,
    change,
    sharePaths: shares.map((share) => share.map((file) => file.path)),
    cut: [...cutSet],
    minPriority: cfg.minPriority,
    submissions: {},
  }
  const filePath = reviewRunFilePath(ctx.dataDir, runId)
  await withReviewRunLock(ctx.dataDir, runId, async () => {
    await atomicWriteJson(filePath, run)
  })
  ctx.note('priority_review', `prepared run ${runId} (${shares.length} shares)`)
  await ctx.flushReceipts()

  const payload = {
    runId,
    root,
    range: rangeLabel,
    reviewerModel: cfg.reviewerModel,
    minPriority: cfg.minPriority,
    shareCount: shares.length,
    shares: tasks.map((item, shareIndex) => ({
      shareIndex,
      files: run.sharePaths[shareIndex] ?? [],
      prompt: item.prompt,
    })),
  }
  return { isError: false, text: JSON.stringify(payload, null, 2) }
}

export async function submitReview(ctx: FeatureContext, rawArgs: unknown): Promise<PriorityReviewToolResult> {
  if (!ctx.config.priority_review.enabled) {
    return { isError: true, text: 'priority_review is off. Switch priority_review=true via modpack_config first.' }
  }
  const env = v.safeParse(SubmitEnvelope, rawArgs)
  if (!env.success) {
    return { isError: true, text: 'review_submit: ' + env.issues.map((issue) => issue.message).join('; ') }
  }
  const { runId, shareIndex } = env.output
  const filePath = reviewRunFilePath(ctx.dataDir, runId)

  const outcome = await withReviewRunLock(ctx.dataDir, runId, async (): Promise<PriorityReviewToolResult> => {
    let raw: unknown
    try {
      raw = await readJsonFile(filePath)
    } catch (error) {
      return { isError: true, text: `review_submit: could not read run ${runId}: ${String(error)}` }
    }
    if (raw === undefined) {
      return { isError: true, text: `review_submit: unknown runId ${JSON.stringify(runId)}` }
    }
    const parsedRun = v.safeParse(RunSchema, raw)
    if (!parsedRun.success) {
      return { isError: true, text: `review_submit: stored run ${runId} is malformed` }
    }
    const run = parsedRun.output
    const sharePaths = run.sharePaths[shareIndex]
    if (sharePaths === undefined) {
      return { isError: true, text: `review_submit: shareIndex ${shareIndex} is out of range (expected 0..${run.sharePaths.length - 1})` }
    }
    const pathSet = new Set(sharePaths)
    const ownFiles = run.change.snapshot.files.filter((file) => pathSet.has(file.path))
    const submission = readSubmission(rawArgs, scopeOf(run.change.root, ownFiles))
    if (submission.kind === 'refused') {
      return { isError: true, text: submission.reason }
    }

    const updated: PersistedReviewRun = {
      ...run,
      submissions: {
        ...run.submissions,
        [String(shareIndex)]: submission.review,
      },
    }
    await atomicWriteJson(filePath, updated)

    const doneCount = Object.keys(updated.submissions).length
    const remaining = updated.sharePaths.length - doneCount
    const summary = receivedText(submission.review)
    if (remaining > 0) {
      return {
        isError: false,
        text: `${summary} (${doneCount}/${updated.sharePaths.length} shares received; ${remaining} remaining).`,
      }
    }
    const mergedOutcomes = updated.sharePaths.map((_, index) => {
      const sub = updated.submissions[String(index)]
      return sub === undefined ? { review: null, reason: 'missing submission' } : { review: sub }
    })
    const merged = merge(mergedOutcomes, updated.minPriority)
    ctx.note('priority_review', `run ${runId} ${merged.verdict.kind}`)
    return {
      isError: false,
      text: `${summary}\n\n${reportTextFromRun(updated)}`,
    }
  })

  await ctx.flushReceipts()
  if (!outcome.isError) {
    // Best-effort cleanup omitted while shares might still inspect run; leave file small in dataDir.
    void fs
  }
  return outcome
}
