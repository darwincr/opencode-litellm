/**
 * models.dev enrichment.
 *
 * LiteLLM's `/v1/models` is lean (and `/v1/model/info` is often blocked
 * for restricted virtual keys), so discovered entries lack pricing,
 * reasoning metadata, and modality info. The community catalog at
 * https://models.dev/api.json carries all of it — including
 * `reasoning_options`, the same metadata OpenCode uses internally to
 * build variant pickers for providers it knows.
 *
 * This module fetches the catalog once per process, indexes every model
 * by id and by provider, matches discovered LiteLLM ids against it
 * (preferring the serving provider's entry, then the maker's; stripping
 * route prefixes like `CLIProxyAnthropic/` and alias suffixes like `-low`),
 * and converts `reasoning_options` into config-level `variants` shaped
 * for the provider's AI SDK adapter — mirroring OpenCode's own
 * effort/budget/toggle → payload mapping.
 */

const MODELS_DEV_URL = 'https://models.dev/api.json'
const FETCH_TIMEOUT_MS = 10000
/** OpenCode's default ceiling for thinking-budget variants. */
const MAX_THINKING_BUDGET = 32000

export interface ModelsDevReasoningOption {
  type?: string
  values?: Array<string | null>
  min?: number
  max?: number
}

export interface ModelsDevModel {
  id?: string
  name?: string
  reasoning?: boolean
  reasoning_options?: ModelsDevReasoningOption[]
  tool_call?: boolean
  attachment?: boolean
  modalities?: { input?: string[]; output?: string[] }
  limit?: { context?: number; output?: number }
  cost?: {
    input?: number
    output?: number
    cache_read?: number
    cache_write?: number
  }
  /** `<maker provider>/<model id>`, e.g. `google/gemini-2.5-pro`. */
  canonical_model_id?: string
}

export interface ModelsDevProvider {
  models?: Record<string, ModelsDevModel>
}

/** True when a catalog price is non-zero (coding/token plans list $0). */
function hasPrice(cost: ModelsDevModel['cost']): boolean {
  return !!cost && [cost.input, cost.output, cost.cache_read, cost.cache_write]
    .some((value) => typeof value === 'number' && value > 0)
}

/**
 * Several catalog providers can list the same model id, and resellers
 * publish their own reasoning levels for it (a generic none…max list on
 * a model whose maker offers low…xhigh) and their own prices (subscription
 * plans list $0). Prefer the maker's own entry — the one whose
 * `<provider>/<id>` is a `canonical_model_id` some entry names (the
 * maker's entry often leaves its own unset) — then the entry that carries
 * the metadata we enrich with. Ties keep the earlier entry.
 */
function entryScore(
  providerID: string,
  m: ModelsDevModel,
  canonicalIds: ReadonlySet<string>,
): number {
  const canonical = canonicalIds.has(`${providerID}/${m.id}`.toLowerCase())
  return (canonical ? 4 : 0) + (m.reasoning_options?.length ? 2 : 0) + (hasPrice(m.cost) ? 1 : 0)
}

/**
 * The catalog indexed by lowercase model id across providers (the map
 * itself, one best entry per id) and per provider (`providers`).
 */
export class ModelsDevIndex extends Map<string, ModelsDevModel> {
  /** Lowercase catalog provider id → lowercase model id → entry. */
  readonly providers = new Map<string, Map<string, ModelsDevModel>>()
}

/** Index every catalog model by lowercase id and by provider. */
export function indexModelsDev(
  data: Record<string, ModelsDevProvider>,
): ModelsDevIndex {
  const canonicalIds = new Set<string>()
  for (const provider of Object.values(data ?? {})) {
    for (const model of Object.values(provider?.models ?? {})) {
      if (typeof model?.canonical_model_id === 'string') {
        canonicalIds.add(model.canonical_model_id.toLowerCase())
      }
    }
  }
  const index = new ModelsDevIndex()
  const scores = new Map<string, number>()
  for (const [providerID, provider] of Object.entries(data ?? {})) {
    const byId = new Map<string, ModelsDevModel>()
    for (const model of Object.values(provider?.models ?? {})) {
      if (!model || typeof model !== 'object' || !model.id) continue
      const key = model.id.toLowerCase()
      if (!byId.has(key)) byId.set(key, model)
      const score = entryScore(providerID, model, canonicalIds)
      if (!index.has(key) || score > scores.get(key)!) {
        index.set(key, model)
        scores.set(key, score)
      }
    }
    index.providers.set(providerID.toLowerCase(), byId)
  }
  return index
}

let catalogPromise: Promise<ModelsDevIndex | null> | null = null

async function fetchCatalog(): Promise<ModelsDevIndex | null> {
  try {
    const response = await fetch(MODELS_DEV_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return null
    return indexModelsDev((await response.json()) as Record<string, ModelsDevProvider>)
  } catch {
    return null
  }
}

/** Fetch + index the catalog, memoized per process. Never throws. */
export function loadModelsDevIndex(): Promise<ModelsDevIndex | null> {
  if (!catalogPromise) catalogPromise = fetchCatalog()
  return catalogPromise
}

/**
 * Route-alias suffixes proxies commonly append to upstream model names
 * (`gemini-3.5-flash-low`, `gpt-oss-120b-medium`). Stripped iteratively
 * as a fallback when the raw id has no catalog entry.
 */
const ALIAS_SUFFIX = /-(extra-low|minimal|none|low|medium|high|xhigh|max)$/

/**
 * Catalog ids to try for a LiteLLM model id, in order: the raw id, the
 * id after the first `/` route segment, after the last `/`, then each of
 * those with `:tag` and alias suffixes stripped.
 */
function candidateIds(id: string): string[] {
  const lower = id.toLowerCase()
  const candidates: string[] = [lower]
  if (lower.includes('/')) {
    candidates.push(lower.slice(lower.indexOf('/') + 1))
    candidates.push(lower.slice(lower.lastIndexOf('/') + 1))
  }
  for (const base of candidates.slice()) {
    let current = base.replace(/:[a-z0-9_-]+$/, '')
    candidates.push(current)
    while (ALIAS_SUFFIX.test(current)) {
      current = current.replace(ALIAS_SUFFIX, '')
      candidates.push(current)
    }
  }
  return [...new Set(candidates)]
}

/** The maker's entry a reseller's entry names as `canonical_model_id`. */
function makerEntry(index: ModelsDevIndex, model: ModelsDevModel): ModelsDevModel | undefined {
  const canonical = model.canonical_model_id?.toLowerCase()
  const slash = canonical ? canonical.indexOf('/') : -1
  if (!canonical || slash <= 0) return undefined
  return index.providers.get(canonical.slice(0, slash))?.get(canonical.slice(slash + 1))
}

/**
 * Match a LiteLLM model id against the catalog. First the entry of the
 * provider that serves the model (`providers`: LiteLLM's
 * `litellm_provider`, e.g. `zai`, when the catalog has that provider),
 * then the best entry across providers, resolved to the maker's entry it
 * names. Resellers list models under the gateway's own id shape
 * (`zai/glm-5.4`), so a raw-id hit alone may be a reseller's entry with
 * fewer modalities or other limits.
 */
export function matchModelsDev(
  index: ModelsDevIndex,
  id: string,
  providers: ReadonlyArray<string | null | undefined> = [],
): ModelsDevModel | undefined {
  const candidates = candidateIds(id)
  for (const provider of providers) {
    const models = provider ? index.providers.get(provider.toLowerCase()) : undefined
    if (!models) continue
    for (const candidate of candidates) {
      const hit = models.get(candidate)
      if (hit) return hit
    }
  }
  for (const candidate of candidates) {
    const hit = index.get(candidate)
    if (hit) return makerEntry(index, hit) ?? hit
  }
  return undefined
}

/**
 * `[major, minor]` of a Claude family id: `claude-opus-4-5-20251101`,
 * `claude-sonnet-4.6`, `claude-opus-5`, `claude-3-7-sonnet-20250219`.
 * Versions are one or two digits, so a date suffix is never read as one.
 */
function claudeVersion(id: string, family: string): [number, number] | null {
  const v = '(\\d{1,2})(?:[.-](\\d{1,2}))?'
  const m = new RegExp(
    `${family}-${v}(?=[.@-]|$)|claude-${v}-${family}(?=[.@-]|$)`,
    'i',
  ).exec(id)
  if (!m) return null
  return [Number(m[1] ?? m[3]), Number(m[2] ?? m[4] ?? 0)]
}

/** Claude Opus ≥ 4.7 (adaptive thinking, summarized display). */
function isOpus47Plus(id: string): boolean {
  const v = claudeVersion(id, 'opus')
  return !!v && (v[0] > 4 || (v[0] === 4 && v[1] >= 7))
}

/** Claude Sonnet ≥ 5 (adaptive thinking, summarized display). */
function isSonnet5Plus(id: string): boolean {
  const v = claudeVersion(id, 'sonnet')
  return !!v && v[0] >= 5
}

/** Claude Haiku ≥ 5 (adaptive thinking, summarized display). */
function isHaiku5Plus(id: string): boolean {
  const v = claudeVersion(id, 'haiku')
  return !!v && v[0] >= 5
}

/** Models whose adaptive thinking traces render as summaries. */
function claudeSummarized(id: string): boolean {
  return isOpus47Plus(id) || isSonnet5Plus(id) || isHaiku5Plus(id) || id.includes('fable-5')
}

/** Models that accept `thinking: {type: "adaptive"}` + `effort`. */
function claudeAdaptiveCapable(id: string): boolean {
  if (claudeSummarized(id)) return true
  return ['opus-4-6', 'opus-4.6', 'sonnet-4-6', 'sonnet-4.6'].some((v) =>
    id.includes(v),
  )
}

/**
 * Build the variant payload for one effort level, shaped for the
 * provider's npm adapter. Returns `null` when the adapter/model can't
 * express effort (the caller then falls back to budget/toggle).
 *
 * The shapes mirror both OpenCode's internal generator and the
 * config-level layout OpenCode accepts (`options` nesting for adapters
 * that pass reasoning config through provider options).
 */
function effortVariant(
  npm: string | undefined,
  modelId: string,
  level: string,
): Record<string, unknown> | null {
  switch (npm) {
    case '@ai-sdk/anthropic': {
      const id = modelId.toLowerCase()
      // Opus 4.5 takes a bare `effort` without a thinking block.
      if (id.includes('opus-4-5') || id.includes('opus-4.5')) {
        return { options: { effort: level } }
      }
      if (!claudeAdaptiveCapable(id)) return null
      return {
        options: {
          thinking: {
            type: 'adaptive',
            ...(claudeSummarized(id) ? { display: 'summarized' } : {}),
          },
          effort: level,
        },
      }
    }
    case '@ai-sdk/google':
      return {
        options: {
          thinkingConfig: { includeThoughts: true, thinkingLevel: level },
        },
      }
    default:
      // openai-compatible and friends: LiteLLM maps `reasoning_effort`
      // onto whatever the upstream understands.
      return { reasoningEffort: level }
  }
}

/** Build `high`/`max` thinking-budget variants (Anthropic/Google only). */
function budgetVariants(
  npm: string | undefined,
  option: ModelsDevReasoningOption,
  outputLimit: number | undefined,
): Record<string, unknown> {
  const payload = (budget: number): Record<string, unknown> | null => {
    switch (npm) {
      case '@ai-sdk/anthropic':
        return { options: { thinking: { type: 'enabled', budgetTokens: budget } } }
      case '@ai-sdk/google':
        return {
          options: {
            thinkingConfig: { includeThoughts: true, thinkingBudget: budget },
          },
        }
      default:
        return null
    }
  }
  const cap = Math.min(
    option.max ?? MAX_THINKING_BUDGET - 1,
    outputLimit ? outputLimit - 1 : MAX_THINKING_BUDGET - 1,
    MAX_THINKING_BUDGET - 1,
  )
  if (cap <= 0) return {}
  const high = Math.min(
    Math.max(option.min ?? 0, Math.floor((cap + 1) / 2)),
    cap,
  )
  const out: Record<string, unknown> = {}
  const highPayload = payload(high)
  const maxPayload = payload(cap)
  if (highPayload) out.high = highPayload
  if (maxPayload) out.max = maxPayload
  return out
}

/**
 * Overlay models.dev metadata onto a config-level model entry built
 * from LiteLLM discovery. Only fills gaps for scalar metadata; always
 * generates `variants` (discovered entries never have any — hand-curated
 * entries are skipped upstream and never reach this function).
 */
export function applyModelsDevMetadata(
  entry: Record<string, unknown>,
  catalog: ModelsDevModel,
  npm: string | undefined,
  modelId: string,
): void {
  if (!entry.cost && catalog.cost) {
    const cost: Record<string, number> = {
      input: catalog.cost.input ?? 0,
      output: catalog.cost.output ?? 0,
    }
    if (catalog.cost.cache_read != null) cost.cache_read = catalog.cost.cache_read
    if (catalog.cost.cache_write != null) cost.cache_write = catalog.cost.cache_write
    entry.cost = cost
  }
  if (!entry.limit && catalog.limit?.context) {
    entry.limit = {
      context: catalog.limit.context,
      output: catalog.limit.output ?? 0,
    }
  }
  if (entry.tool_call == null && catalog.tool_call != null) entry.tool_call = catalog.tool_call
  if (entry.reasoning == null && catalog.reasoning != null) entry.reasoning = catalog.reasoning
  if (entry.attachment == null && catalog.attachment != null) entry.attachment = catalog.attachment
  if (entry.attachment == null && catalog.modalities?.input?.includes('image')) {
    entry.attachment = true
  }
  if (!entry.modalities && catalog.modalities?.input?.length) {
    entry.modalities = {
      input: catalog.modalities.input,
      output: catalog.modalities.output ?? ['text'],
    }
  }

  const reasoningOptions = catalog.reasoning_options ?? []
  if (entry.reasoning === false || entry.variants || reasoningOptions.length === 0) return

  const effort = reasoningOptions.find(
    (o) => o.type === 'effort' && Array.isArray(o.values) && o.values.length > 0,
  )
  const budget = reasoningOptions.find((o) => o.type === 'budget_tokens')
  const toggle = reasoningOptions.some((o) => o.type === 'toggle')

  const variants: Record<string, unknown> = {}
  if (effort) {
    for (const value of effort.values!) {
      const level = value === null ? 'none' : String(value)
      const payload = effortVariant(npm, modelId, level)
      if (payload) variants[level] = payload
    }
  }
  if (Object.keys(variants).length === 0 && budget) {
    Object.assign(
      variants,
      budgetVariants(npm, budget, (catalog.limit?.output ?? undefined)),
    )
  }
  if (Object.keys(variants).length === 0 && toggle) {
    // Mirror the common LiteLLM convention: reasoning is on by default,
    // a `none` variant turns it off. Only meaningful for adapters that
    // send `reasoning_effort`.
    if (npm !== '@ai-sdk/anthropic' && npm !== '@ai-sdk/google') {
      variants.none = { reasoningEffort: 'none' }
    }
  }

  if (Object.keys(variants).length > 0) {
    entry.variants = variants
    // Adapters that thread reasoning through provider options also want
    // a sane default for the variant-less selection.
    if (effort && npm === '@ai-sdk/google') {
      entry.options ??= { thinkingConfig: { includeThoughts: true } }
    }
    if (effort && npm === '@ai-sdk/anthropic' && claudeAdaptiveCapable(modelId.toLowerCase())) {
      entry.options ??= {
        thinking: {
          type: 'adaptive',
          ...(claudeSummarized(modelId.toLowerCase()) ? { display: 'summarized' } : {}),
        },
      }
    }
  }
}
