import * as v from '../../vendor/valibot/index.mjs'
import { FEATURES, type FeatureId } from './features'

export type Standing =
  | { readonly kind: 'running'; readonly note: string | null; readonly fallbacks: readonly string[]; readonly dropped: number }
  | { readonly kind: 'failed'; readonly reason: string }

const RUNNING: Standing = { kind: 'running', note: null, fallbacks: [], dropped: 0 }
const MAX_FALLBACKS = 8
const MAX_LENGTH = 200

export function oneLine(value: unknown): string {
  const text = (value instanceof Error ? value.message : String(value)).replace(/\s+/g, ' ').trim()
  return text.length > MAX_LENGTH ? text.slice(0, MAX_LENGTH - 1) + '…' : text
}

const StandingSchema = v.variant('kind', [
  v.object({
    kind: v.literal('running'),
    note: v.nullable(v.string()),
    fallbacks: v.array(v.string()),
    dropped: v.number(),
  }),
  v.object({
    kind: v.literal('failed'),
    reason: v.string(),
  }),
])

const ReceiptsSchema = v.record(v.string(), StandingSchema)
const FEATURE_SET: ReadonlySet<string> = new Set(FEATURES.map((feature) => feature.id))

export class Receipts {
  readonly #standing = new Map<FeatureId, Standing>()

  failed(id: FeatureId, error: unknown): void {
    this.#standing.set(id, { kind: 'failed', reason: oneLine(error) })
  }

  note(id: FeatureId, text: string): void {
    const standing = this.standing(id)
    if (standing.kind === 'running') this.#standing.set(id, { ...standing, note: oneLine(text) })
  }

  fellBack(id: FeatureId, note: string): void {
    const standing = this.standing(id)
    if (standing.kind !== 'running') return
    const line = oneLine(note)
    if (standing.fallbacks.includes(line)) return
    this.#standing.set(
      id,
      standing.fallbacks.length < MAX_FALLBACKS
        ? { ...standing, fallbacks: [...standing.fallbacks, line] }
        : { ...standing, dropped: standing.dropped + 1 },
    )
  }

  standing(id: FeatureId): Standing {
    return this.#standing.get(id) ?? RUNNING
  }

  toJSON(): Record<string, Standing> {
    const out: Record<string, Standing> = {}
    for (const [id, standing] of this.#standing) out[id] = standing
    return out
  }

  static fromJSON(raw: unknown): Receipts {
    const receipts = new Receipts()
    const parsed = v.safeParse(ReceiptsSchema, raw)
    if (!parsed.success) return receipts
    for (const feature of FEATURES) {
      if (!FEATURE_SET.has(feature.id)) continue
      const entry = parsed.output[feature.id]
      if (entry !== undefined) receipts.#standing.set(feature.id, entry)
    }
    return receipts
  }
}
