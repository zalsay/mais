import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import type { MaisBotModelConfig } from '@dsh-hub/protocol'
import { maisBotModelSelector } from '../src/utils/maisBotModel.js'
import { useHubStore } from '../src/stores/hubStore.js'

it('adds the Mais Bot-only icon model selector on the right of the composer without changing remote Agent mention routing', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
  const botView = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
  const modelHelper = await readFile(resolve(process.cwd(), 'packages/web-ui/src/utils/maisBotModel.ts'), 'utf8')
  expect(source).toContain('aria-label="Mais Bot 模型选择"')
  expect(source).toContain('variant="icon"')
  expect(source).toContain('modelSelectorStatus')
  expect(botView).toContain('aria-label="Mais Bot 模型选择"')
  expect(botView).toContain('variant="icon"')
  expect(source).toContain("action: 'select'")
  expect(modelHelper).toContain('当前主会话暂不支持切换')
  expect(source).toContain('selectedAgent')
  expect(source).toContain('向 @${selectedAgent.displayName} 发送消息')
})

it('shows a confirmed model only after the Hub acknowledges it and refreshes actual state on rejection', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  const pinia = createPinia()
  try {
    const config = { models: [{ id: 'flash', name: 'Flash', available: true, selectable: true }, { id: 'pro', name: 'Pro', available: true, selectable: true }],
      defaultModel: null, serverDefaultModel: null, selectedModel: null, currentModel: 'flash', sessionExists: true, sessionConnected: true, canSelect: true, canSave: true, busy: false }
    const pending = Promise.withResolvers<Response>()
    const fetch = vi.fn(async (_path: string, init?: RequestInit) => init?.method === 'PUT' ? pending.promise : Response.json(config))
    vi.stubGlobal('fetch', fetch)
    const store = useHubStore(pinia)
    await store.refreshMaisBotModelConfig()
    const update = store.updateMaisBotModelConfig({ action: 'select', model: 'pro' })
    expect(store.maisBotModelSaving).toBe(true)
    expect(store.maisBotModelConfig?.currentModel).toBe('flash')
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/mais-bot/model-config')
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ action: 'select', model: 'pro' })
    pending.resolve(Response.json({ ...config, selectedModel: 'pro', currentModel: 'pro' }))
    await update
    expect(store.maisBotModelConfig?.currentModel).toBe('pro')
    fetch.mockImplementationOnce(async () => Response.json({ message: 'ACP 未确认切换' }, { status: 409 }))
    fetch.mockImplementationOnce(async () => Response.json({ ...config, selectedModel: 'pro', currentModel: null, canSelect: false }))
    await expect(store.updateMaisBotModelConfig({ action: 'select', model: 'flash' })).rejects.toThrow('ACP 未确认切换')
    expect(store.maisBotModelConfig?.currentModel).toBeNull()
    expect(store.maisBotModelConfig?.selectedModel).toBe('pro')
    expect(store.maisBotModelConfig?.canSelect).toBe(false)
  } finally { disposePinia(pinia); vi.unstubAllGlobals() }
})


it('distinguishes a pending choice from the confirmed model in both Mais Bot selectors', () => {
  const config: MaisBotModelConfig = {
    nativeSettingsUrl: null, models: [{ id: 'pro', name: 'Pro', available: true, selectable: true }],
    defaultModel: null, serverDefaultModel: 'pro', selectedModel: 'pro', currentModel: null,
    sessionExists: true, sessionConnected: false, canSelect: true, canSave: true, busy: false,
  }
  expect(maisBotModelSelector(config)).toMatchObject({ selected: 'pro', pending: true, disabled: false,
    options: [{ value: '', label: '沿用原会话设置' }, { value: 'pro', label: 'Pro（待恢复）' }],
  })
  expect(maisBotModelSelector({ ...config, sessionConnected: true, currentModel: 'older' })).toMatchObject({
    selected: 'older', pending: false, options: [{ value: '', disabled: true }, { value: 'older', disabled: true }, { value: 'pro' }],
  })
  expect(maisBotModelSelector({ ...config, sessionConnected: true, canSelect: false })).toMatchObject({
    selected: '', pending: false, disabled: true,
  })
})
