import * as v from '../vendor/valibot/index.mjs'
import { PROCESS_ENV } from './core/key-variable'
import { runDecisionConsolidation, runDecisionExtraction } from './features/decision-memory'
import { createFeatureContext, readStdinText } from './features/shared'
import { runWatchdogReview } from './features/turn-watchdog'

const ExtractJob = v.object({
  kind: v.literal('extract'),
  dataDir: v.string(),
  pluginDir: v.string(),
  conversationId: v.string(),
  workspaceRoot: v.string(),
  transcriptPath: v.string(),
  prompt: v.string(),
})

const ConsolidateJob = v.object({
  kind: v.literal('consolidate'),
  dataDir: v.string(),
  pluginDir: v.string(),
  conversationId: v.string(),
  workspaceRoot: v.string(),
})

const WatchdogJob = v.object({
  kind: v.literal('watchdog'),
  dataDir: v.string(),
  pluginDir: v.string(),
  conversationId: v.string(),
  workspaceRoot: v.string(),
  transcriptPath: v.string(),
})

const WorkerJob = v.variant('kind', [ExtractJob, ConsolidateJob, WatchdogJob])

async function main(): Promise<void> {
  const raw = await readStdinText()
  if (raw.trim() === '') return
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return
  }
  const parsed = v.safeParse(WorkerJob, json)
  if (!parsed.success) return

  const job = parsed.output
  const ctx = await createFeatureContext({
    dataDir: job.dataDir,
    pluginDir: job.pluginDir,
    conversationId: job.conversationId,
    workspaceRoot: job.workspaceRoot,
    transcriptPath: 'transcriptPath' in job ? job.transcriptPath : '',
    envSource: PROCESS_ENV,
  })

  switch (job.kind) {
    case 'extract':
      await runDecisionExtraction(ctx, job.prompt)
      break
    case 'consolidate':
      await runDecisionConsolidation(ctx)
      break
    case 'watchdog':
      await runWatchdogReview(ctx)
      break
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`[agy-modpack worker] ${message}\n`)
})
