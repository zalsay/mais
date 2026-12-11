import { describe, expect, it } from 'vitest'
import { apply } from '../src/index.js'
import { resolveAcpApiProxy } from '../src/adapter-selection.js'
import { createV2ApiProxyShim } from '../src/v2-adapter.js'
import { resolveNodeConfig } from '../src/config.js'
import { startReverseTunnelConnector } from '../src/transport.js'

function makeProxy() {
  return { marker: 'legacy' }
}

describe('ACP DSH adapter compatibility', () => {
  it('prefers sessionController when both controller and legacy apiProxy are available', () => {
    const proxy = makeProxy()
    const ctx = {
      get: (key: string) => key === 'sessionController' ? { list: async () => ({ items: [] }) }
        : key === 'apiProxy' ? proxy : undefined,
    }

    const selection = resolveAcpApiProxy(ctx as never)
    expect(selection?.kind).toBe('sessionController')
    expect(selection?.apiProxy).not.toBe(proxy)
  })

  it('retains legacy apiProxy selection when there is no sessionController', () => {
    const proxy = makeProxy()
    const selection = resolveAcpApiProxy({ get: (key: string) => key === 'apiProxy' ? proxy : undefined } as never)
    expect(selection).toEqual({ kind: 'apiProxy', apiProxy: proxy })
  })

  it('does not initiate a registration when hubUrl has no non-empty API key', async () => {
    const warnings: string[] = []
    let registered = false
    const legacyProxy = {
      get: (key: string) => key === 'apiProxy' ? legacyProxy : undefined,
      inject: (services: string[], callback: (ctx: unknown) => void) => {
        if (legacyProxy.get(services[0]!) !== undefined) callback(legacyProxy)
      },
      effect: (callback: () => () => void) => { callback() },
      logger: {
        info: () => undefined,
        warn: (message: string) => warnings.push(message),
        error: () => undefined,
      },
    }
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      registered = true
      throw new Error('registration should not run without a key')
    }) as typeof fetch

    try {
      apply(legacyProxy as never, { hubUrl: 'http://127.0.0.1:1', apiKey: '   ' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(registered).toBe(false)
      expect(warnings.some(message => message.includes('without apiKey'))).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('never logs an untrusted registration response body', async () => {
    const logs: string[] = []
    const logger = {
      info: (message: string) => logs.push(message),
      warn: (message: string) => logs.push(message),
      error: (message: string) => logs.push(message),
    }
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('echoed-secret-key', { status: 401 })) as typeof fetch
    const stop = startReverseTunnelConnector(resolveNodeConfig({
      hubUrl: 'http://127.0.0.1:1',
      apiKey: 'test-key-never-log',
      reconnectMinMs: 1000,
    }), () => ({}) as never, logger)

    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(logs.some(message => message.includes('status=401'))).toBe(true)
      expect(logs.join('\n')).not.toContain('echoed-secret-key')
      expect(logs.join('\n')).not.toContain('test-key-never-log')
    } finally {
      await stop()
      globalThis.fetch = originalFetch
    }
  })

  it('coalesces late service injections and mounts only one adapter, preferring sessionController', async () => {
    const legacyProxy = { marker: 'legacy' }
    const listeners = new Map<string, (ctx: unknown) => void>()
    const routes: unknown[] = []
    const ctx = {
      get: () => undefined,
      inject: (services: string[], callback: (childCtx: unknown) => void) => {
        listeners.set(services[0]!, callback)
      },
      effect: (callback: () => () => void | Promise<void>) => { cleanup = callback() },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    }
    let current: Record<string, unknown> = { apiProxy: legacyProxy }
    const childCtx = {
      ...ctx,
      get: (key: string) => current[key],
      agents: {},
    }
    let cleanup: (() => void | Promise<void>) | undefined
    const webServer = {
      registerUpgrade(route: unknown) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    }
    current.webServer = webServer

    apply(ctx as never, { mountOnWebServer: true, tokenDigests: [{ id: 'test', sha256: '0'.repeat(64) }] })
    listeners.get('apiProxy')?.(childCtx)
    current.sessionController = { list: async () => ({ items: [] }) }
    listeners.get('sessionController')?.(childCtx)
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(routes).toHaveLength(1)
    listeners.get('apiProxy')?.(childCtx)
    listeners.get('sessionController')?.(childCtx)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(routes).toHaveLength(1)
    await cleanup?.()
    expect(routes).toHaveLength(0)
  })

  it('resolves v2 sessions.models current selection from projections before catalog.default', async () => {
    let modelSelectionProjection: unknown = {
      lastUsed: { provider: 'openai', model: 'gpt-old' },
      next: { provider: 'sub-claude', model: 'claude-sonnet-4-6', reasoningEffort: 'high' },
    }
    const ctx = {
      get: (key: string) => key === 'sessionController'
        ? {
            modelCatalog: async () => ({
              default: { provider: 'sub', model: 'deepseek-v4.1-flash' },
              routableProviders: ['sub', 'sub-claude'],
              groups: [{ id: 'sub', name: 'Sub', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek Flash' }] }],
              failures: [],
            }),
            state: async () => ({ cursor: 1, active: true, running: false, queue: [], pendingInput: null }),
            projections: async () => ({ values: { modelSelection: modelSelectionProjection } }),
          }
        : undefined,
    }

    const shim = createV2ApiProxyShim(ctx as never)
    const withNext = await shim.sessions.models({ payload: { sessionId: 's1' } })
    expect(withNext.result).toEqual({
      ok: true,
      value: {
        routable: true,
        current: { provider: 'sub-claude', model: 'claude-sonnet-4-6', reasoningEffort: 'high' },
        groups: [{ id: 'sub', name: 'Sub', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek Flash' }] }],
        failures: [],
      },
    })

    modelSelectionProjection = {
      lastUsed: { provider: 'sub', model: 'gpt-6.2-sol' },
      next: null,
    }
    const withLastUsed = await shim.sessions.models({ payload: { sessionId: 's1' } })
    expect((withLastUsed.result as { ok: true; value: { current: unknown } }).value.current).toEqual({
      provider: 'sub',
      model: 'gpt-6.2-sol',
    })

    modelSelectionProjection = { lastUsed: null, next: null }
    const withFallback = await shim.sessions.models({ payload: { sessionId: 's1' } })
    expect((withFallback.result as { ok: true; value: { current: unknown } }).value.current).toEqual({
      provider: 'sub',
      model: 'deepseek-v4.1-flash',
    })
  })
})
