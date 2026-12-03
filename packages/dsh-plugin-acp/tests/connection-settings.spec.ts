import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.js'
import { Config, type AcpNodeRuntimeConfig } from '../src/config.js'

describe('Mais connection settings', () => {
  it('exposes volatile, write-only keys without making the forward listener editable', () => {
    expect(Config.dict?.hubUrl?.meta.volatile).toBe(true)
    expect(Config.dict?.apiKey?.meta).toMatchObject({ volatile: true, role: 'secret' })
    expect(Config.dict?.hubToken?.meta).toMatchObject({ volatile: true, role: 'secret' })
    expect(Config.dict?.mountOnWebServer?.meta.volatile).not.toBe(true)
  })

  it('starts and stops only the reverse tunnel when editable settings change', async () => {
    vi.useFakeTimers()
    const register = vi.fn(async (_input: Parameters<typeof fetch>[0]) => new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', register)
    let hubUrl: string | undefined
    let apiKey: string | undefined
    const config: AcpNodeRuntimeConfig = {
      hubUrl: { get: () => hubUrl },
      apiKey: { get: () => apiKey },
      mountOnWebServer: true,
      tokenDigests: [{ id: 'test', sha256: '0'.repeat(64) }],
    }
    const mountForward = vi.fn(() => vi.fn())
    const cleanups: (() => void | Promise<void>)[] = []
    let onSettingsChange: (() => void) | undefined
    const offSettings = vi.fn()
    const base = {
      effect(fn: () => () => void | Promise<void>) { cleanups.push(fn()) },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    }
    const child = {
      ...base,
      agents: {},
      get: (name: string) => name === 'sessionController' ? { list: async () => ({ items: [] }) }
        : name === 'webServer' ? { registerUpgrade: mountForward } : undefined,
    }
    const owner = {
      ...base,
      inject: (deps: string[], fn: (ctx: typeof child) => void) => {
        if (deps[0] === 'sessionController') fn(child)
      },
      on: (name: string, fn: () => void) => {
        expect(name).toBe('loader/volatile-update')
        onSettingsChange = fn
        return offSettings
      },
    }
    try {
      apply(owner as never, config)
      await vi.advanceTimersByTimeAsync(1)
      expect(register).not.toHaveBeenCalled()

      hubUrl = 'http://127.0.0.1:1/dsh-hub'
      apiKey = 'isolated-test-key'
      onSettingsChange?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(register).toHaveBeenCalledOnce()
      expect(register.mock.calls[0]?.[0]).toBe('http://127.0.0.1:1/dsh-hub/v1/nodes/register')

      apiKey = undefined
      onSettingsChange?.()
      await vi.advanceTimersByTimeAsync(2000)
      expect(register).toHaveBeenCalledOnce()
      expect(mountForward).toHaveBeenCalledOnce()
    } finally {
      for (const cleanup of cleanups) await cleanup()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
    expect(offSettings).toHaveBeenCalledOnce()
  })
})
