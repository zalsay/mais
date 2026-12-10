import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.js'
import { Config, resolveNodeConfig, type AcpNodeRuntimeConfig } from '../src/config.js'

describe('Mais connection settings', () => {
  it('exposes volatile, write-only keys without making the forward listener editable', () => {
    expect(Config.dict?.hubUrl?.meta.volatile).toBe(true)
    expect(Config.dict?.apiKey?.meta).toMatchObject({ volatile: true, role: 'secret' })
    expect(Config.dict?.hubToken?.meta).toMatchObject({ volatile: true, role: 'secret' })
    expect(Config.dict?.reconnectToggle?.meta).toMatchObject({ volatile: true, hidden: true })
    expect(Config.dict?.mountOnWebServer?.meta.volatile).not.toBe(true)
  })

  it.each([
    [undefined, 'https://mais.meetlife.com.cn'],
    ['https://mais.example/custom', 'https://mais.example/custom'],
    ['', undefined],
  ])('uses the default address only when the address is absent (%s)', (hubUrl, expected) => {
    expect(resolveNodeConfig({ hubUrl }).hubUrl).toBe(expected)
    expect(resolveNodeConfig(Config(hubUrl === undefined ? {} : { hubUrl })).hubUrl).toBe(expected)
  })

  it('reconnects immediately with the saved credentials and cancels the old retry', async () => {
    vi.useFakeTimers()
    const register = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', register)
    let hubUrl: string | undefined
    let apiKey: string | undefined
    let reconnectToggle = false
    const config: AcpNodeRuntimeConfig = {
      hubUrl: { get: () => hubUrl },
      apiKey: { get: () => apiKey },
      reconnectToggle: { get: () => reconnectToggle },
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

      await vi.advanceTimersByTimeAsync(100)
      reconnectToggle = true
      onSettingsChange?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(register).toHaveBeenCalledTimes(2)
      expect(register.mock.calls[1]?.[0]).toBe(register.mock.calls[0]?.[0])
      expect(new Headers(register.mock.calls[1]?.[1]?.headers).get('x-dsh-api-key')).toBe('isolated-test-key')
      expect(vi.getTimerCount()).toBe(1)

      // A duplicate update with identical settings must not trigger another connector.
      onSettingsChange?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(register).toHaveBeenCalledTimes(2)

      // A second button press works in the opposite toggle direction.
      reconnectToggle = false
      onSettingsChange?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(register).toHaveBeenCalledTimes(3)
      expect(vi.getTimerCount()).toBe(1)

      apiKey = undefined
      onSettingsChange?.()
      await vi.advanceTimersByTimeAsync(2000)
      expect(register).toHaveBeenCalledTimes(3)
      expect(mountForward).toHaveBeenCalledOnce()
    } finally {
      for (const cleanup of cleanups) await cleanup()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
    expect(offSettings).toHaveBeenCalledOnce()
  })
})
