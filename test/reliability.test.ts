import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin from '../src'
import type { Context } from '@opencode/plugin/promise/plugin'
import { toProviderModels } from '../src/plugin/v2'
import { applyModelsDevMetadata, indexModelsDev, matchModelsDev } from '../src/utils/models-dev'

afterEach(() => vi.unstubAllGlobals())

function discovery(models: Array<Record<string, unknown>>) {
  vi.stubGlobal('fetch', vi.fn(async (input) => {
    if (String(input).endsWith('/v1/model/info')) {
      return Response.json({ data: models.map(({ id, ...model_info }) => ({ model_name: id, model_info })) })
    }
    return Response.json({ data: models.map(({ id }) => ({ id })) })
  }))
}

function host(settings: Record<string, unknown>) {
  const provider = {
    id: 'litellm', name: 'LiteLLM', activation: 'enabled',
    package: '@opencode/ai/providers/openai-compatible', settings,
  }
  let providers = [provider]
  let promptHook: (() => Promise<void>) | undefined
  // OpenCode replays transforms onto fresh source definitions on every rebuild.
  const curated = new Map<string, any>()
  let published = new Map<string, any>()
  let transform: any
  const replay = () => transform({
    get: () => ({ provider, models: new Map(curated) }),
    models: { set: (_id: string, models: any[]) => { published = new Map(models.map(model => [model.id, model])) } },
  })
  const events: any[] = []
  let wake: (() => void) | undefined
  const context = {
    options: {},
    location: { directory: '/workspace' },
    provider: {
      list: async () => ({ data: providers }),
      transform: async (fn: any) => { transform = fn; replay(); return { dispose: async () => {} } },
      reload: vi.fn(async () => replay()),
    },
    mcp: { transform: async () => ({ dispose: async () => {} }), reload: vi.fn(async () => {}) },
    session: { hook: async (_name: string, hook: () => Promise<void>) => {
      promptHook = hook
      return { dispose: async () => {} }
    } },
    event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
      signal.addEventListener('abort', () => wake?.(), { once: true })
      while (!signal.aborted) {
        if (!events.length) await new Promise<void>(resolve => { wake = resolve })
        if (events.length) yield events.shift()
      }
    })() },
  } as unknown as Context
  return {
    context, curated, replay,
    models: () => published,
    providers: (value: typeof providers) => { providers = value },
    provider,
    prompt: async () => promptHook?.(),
    emit: (type: string, location?: { directory: string }) => { events.push({ type, location }); wake?.() },
  }
}

const settings = { baseURL: 'http://proxy.example/v1', apiKey: 'test-key', modelsDev: false }

describe('model discovery reliability', () => {
  it('waits for late provider discovery before admitting the first prompt', async () => {
    discovery([{ id: 'ready', mode: 'chat' }])
    const app = host(settings)
    app.providers([])
    const cleanup = await plugin.setup(app.context)
    app.providers([app.provider])
    await app.prompt()
    expect([...app.models().keys()]).toEqual(['ready'])
    await cleanup?.()
  })

  it('prefers the maker catalog entry over earlier resellers listing the same id', () => {
    const cost = { input: 1, output: 2 }
    const index = indexModelsDev({
      reseller: { models: { 'gemini-x': {
        id: 'gemini-x', canonical_model_id: 'google/gemini-x', cost,
        reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high', 'max'] }],
      } } },
      google: { models: { 'gemini-x': {
        id: 'gemini-x', canonical_model_id: 'google/gemini-x', cost,
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }],
      } } },
      later: { models: { 'gemini-x': {
        id: 'gemini-x', canonical_model_id: 'google/gemini-x', cost,
        reasoning_options: [{ type: 'effort', values: ['low'] }],
      } } },
    })
    expect(matchModelsDev(index, 'CLIProxyGemini/gemini-x-xhigh')?.reasoning_options)
      .toEqual([{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }])

    // Without a maker entry, the richest entry wins and ties keep the first.
    const fallback = indexModelsDev({
      bare: { models: { m: { id: 'm' } } },
      first: { models: { m: { id: 'm', cost, reasoning_options: [{ type: 'effort', values: ['high'] }] } } },
      second: { models: { m: { id: 'm', cost, reasoning_options: [{ type: 'effort', values: ['low'] }] } } },
    })
    expect(fallback.get('m')?.reasoning_options).toEqual([{ type: 'effort', values: ['high'] }])

    // The maker's entry often leaves its own `canonical_model_id` unset;
    // a reseller naming it is enough.
    const unnamed = indexModelsDev({
      reseller: { models: { 'claude-x': {
        id: 'claude-x', canonical_model_id: 'anthropic/claude-x', cost,
        reasoning_options: [{ type: 'effort', values: ['none', 'low', 'high'] }],
      } } },
      anthropic: { models: { 'claude-x': {
        id: 'claude-x', cost,
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
      } } },
    })
    expect(unnamed.get('claude-x')?.reasoning_options)
      .toEqual([{ type: 'effort', values: ['low', 'high', 'max'] }])
  })

  it('prefers the serving provider entry, then the maker entry a reseller id resolves to', () => {
    const cost = { input: 1.4, output: 4.4 }
    const effort = [{ type: 'effort', values: ['low', 'high', 'max'] }]
    const index = indexModelsDev({
      vercel: { models: { 'zai/glm-x': {
        id: 'zai/glm-x', canonical_model_id: 'zhipuai/glm-x', cost, reasoning_options: effort,
        modalities: { input: ['text', 'image'], output: ['text'] }, limit: { context: 1048576, output: 262144 },
      } } },
      zai: { models: { 'glm-x': {
        id: 'glm-x', canonical_model_id: 'zhipuai/glm-x', cost, reasoning_options: effort,
        modalities: { input: ['text', 'image', 'video', 'pdf'], output: ['text'] }, limit: { context: 1000000, output: 131072 },
      } } },
      zhipuai: { models: { 'glm-x': {
        id: 'glm-x', canonical_model_id: 'zhipuai/glm-x', cost: { input: 1.2, output: 4.2 }, reasoning_options: effort,
        modalities: { input: ['text', 'image', 'video', 'pdf'], output: ['text'] }, limit: { context: 1000000, output: 131072 },
      } } },
    })
    // LiteLLM's provider names the catalog provider that serves the model.
    expect(matchModelsDev(index, 'zai/glm-x', [undefined, 'ZAI'])?.cost).toEqual(cost)
    // Without one, the reseller's raw-id hit resolves to the maker's entry.
    const maker = matchModelsDev(index, 'zai/glm-x', ['cliproxy'])
    expect(maker?.cost).toEqual({ input: 1.2, output: 4.2 })
    expect(maker?.modalities?.input).toEqual(['text', 'image', 'video', 'pdf'])
    expect(maker?.limit).toEqual({ context: 1000000, output: 131072 })
  })

  it('ranks priced catalog entries above $0 subscription-plan entries', () => {
    const effort = [{ type: 'effort', values: ['high'] }]
    const index = indexModelsDev({
      'coding-plan': { models: { m: { id: 'm', cost: { input: 0, output: 0, cache_read: 0 }, reasoning_options: effort } } },
      paid: { models: { m: { id: 'm', cost: { input: 1, output: 3 }, reasoning_options: effort } } },
    })
    expect(matchModelsDev(index, 'route/m')?.cost).toEqual({ input: 1, output: 3 })
  })

  it('builds adaptive effort variants for Claude Haiku 5+ and never reads a date as a version', () => {
    const effort = { reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'max'] }] }
    const haiku: Record<string, any> = {}
    applyModelsDevMetadata(haiku, effort, '@ai-sdk/anthropic', 'CLIProxyAnthropic/claude-haiku-5-5')
    expect(haiku.variants).toEqual({
      low: { options: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'low' } },
      max: { options: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'max' } },
    })
    for (const id of ['claude-haiku-4-5-20251001', 'claude-3-5-haiku-20241022',
      'claude-3-7-sonnet-20250219', 'claude-opus-4-20250514']) {
      const entry: Record<string, any> = {}
      applyModelsDevMetadata(entry, effort, '@ai-sdk/anthropic', id)
      expect(entry.variants, id).toBeUndefined()
    }
  })

  it('uses catalog metadata to fill gaps without overriding explicit proxy capabilities', () => {
    const model: Record<string, unknown> = {
      tool_call: false, reasoning: false, attachment: false,
      modalities: { input: ['text'], output: ['text'] },
    }
    applyModelsDevMetadata(model, {
      tool_call: true, reasoning: true, attachment: true,
      modalities: { input: ['text', 'image'], output: ['text'] },
      reasoning_options: [{ type: 'effort', values: ['high'] }],
    }, '@ai-sdk/openai-compatible', 'chat')
    expect(model).toEqual({
      tool_call: false, reasoning: false, attachment: false,
      modalities: { input: ['text'], output: ['text'] },
    })
    const missing: Record<string, unknown> = {}
    applyModelsDevMetadata(missing, {
      tool_call: false, reasoning: false, attachment: false,
      modalities: { input: ['text'], output: ['text'] },
    }, '@ai-sdk/openai-compatible', 'text-only')
    expect(toProviderModels('litellm', { 'text-only': missing })[0].capabilities)
      .toEqual({ tools: false, input: ['text'], output: ['text'] })
  })

  it('preserves explicit false capabilities from LiteLLM metadata on both versions', async () => {
    discovery([{
      id: 'text-only', mode: 'chat', supports_function_calling: false,
      supports_vision: false, supports_reasoning: false,
    }])
    const legacy = await plugin.server({} as never)
    const config = { provider: { litellm: { options: settings, models: {} } } }
    await legacy.config!(config as never)
    expect(config.provider.litellm.models).toMatchObject({ 'text-only': {
      tool_call: false, attachment: false, reasoning: false,
      modalities: { input: ['text'], output: ['text'] },
    } })
    expect(toProviderModels('litellm', config.provider.litellm.models)[0].capabilities)
      .toEqual({ tools: false, input: ['text'], output: ['text'] })
  })

  it('keeps video and rerank endpoints out of the chat model picker', async () => {
    discovery([
      { id: 'chat', mode: 'chat' }, { id: 'response-model', mode: 'responses' },
      { id: 'minimax/MiniMax-H3', mode: 'video' },
      { id: 'ranker', mode: 'rerank' },
    ])
    const legacy = await plugin.server({} as never)
    const config = { provider: { litellm: { options: settings, models: {} } } }
    await legacy.config!(config as never)
    expect(Object.keys(config.provider.litellm.models)).toEqual(['chat', 'response-model'])
  })

  it('preserves newly curated overrides of previously discovered models on replay', async () => {
    discovery([{ id: 'chat', mode: 'chat' }])
    const app = host(settings)
    const cleanup = await plugin.setup(app.context)
    expect(app.models().get('chat').name).toBe('chat')
    app.curated.set('chat', { id: 'chat', name: 'My curated name', limit: { context: 8192, output: 1024 } })
    app.replay()
    expect(app.models().get('chat')).toEqual(app.curated.get('chat'))
    await cleanup?.()
  })

  it('refreshes the inventory on a new session and drops removed proxy models', async () => {
    discovery([{ id: 'old', mode: 'chat' }])
    const app = host(settings)
    app.curated.set('manual', { id: 'manual', name: 'Manual' })
    const cleanup = await plugin.setup(app.context)
    discovery([{ id: 'new', mode: 'chat' }])
    app.emit('session.created')
    await vi.waitFor(() => expect([...app.models().keys()]).toEqual(['manual', 'new']))
    await cleanup?.()
  })

  it('ignores session and provider events from other workspace locations', async () => {
    discovery([{ id: 'working', mode: 'chat' }])
    const app = host(settings)
    const cleanup = await plugin.setup(app.context)
    const fetcher = vi.mocked(fetch)
    fetcher.mockClear()
    app.emit('session.created', { directory: '/another-workspace' })
    app.emit('provider.updated', { directory: '/another-workspace' })
    // Flush the event iterator and any queued reconciliation without timers.
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    expect(fetcher).not.toHaveBeenCalled()
    discovery([{ id: 'refreshed', mode: 'chat' }])
    app.emit('session.created', { directory: '/workspace' })
    await vi.waitFor(() => expect([...app.models().keys()]).toEqual(['refreshed']))
    await cleanup?.()
  })

  it('retains the last working inventory when the proxy is temporarily unavailable', async () => {
    discovery([{ id: 'working', mode: 'chat' }])
    const app = host(settings)
    const cleanup = await plugin.setup(app.context)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('proxy offline') }))
    app.emit('session.created')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    expect([...app.models().keys()]).toEqual(['working'])
    discovery([{ id: 'recovered', mode: 'chat' }])
    app.emit('session.created')
    await vi.waitFor(() => expect([...app.models().keys()]).toEqual(['recovered']))
    await cleanup?.()
  })
})
