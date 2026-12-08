import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import type { MaisBotModelConfig } from '@dsh-hub/protocol'
import { DEFAULT_REASONING_EFFORT, normalizeReasoningEffort, REASONING_EFFORT_LEVELS } from '../src/utils/reasoningEffort.js'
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

it('includes the low-to-xhigh reasoning effort slider (default medium) in both PC and mobile model pickers', async () => {
  expect(REASONING_EFFORT_LEVELS).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(DEFAULT_REASONING_EFFORT).toBe('medium')
  expect(normalizeReasoningEffort(undefined)).toBe('medium')
  expect(normalizeReasoningEffort('unknown')).toBe('medium')
  expect(normalizeReasoningEffort('xhigh')).toBe('xhigh')

  const [sliderSource, studioSelectSource, leftPanelSource, botViewSource, composerSource, sessionViewSource] = await Promise.all([
    readFile(resolve(process.cwd(), 'packages/web-ui/src/components/ReasoningEffortSlider.vue'), 'utf8'),
    readFile(resolve(process.cwd(), 'packages/web-ui/src/components/StudioSelect.vue'), 'utf8'),
    readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8'),
    readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8'),
    readFile(resolve(process.cwd(), 'packages/web-ui/src/components/DshComposer.vue'), 'utf8'),
    readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8'),
  ])

  expect(sliderSource).toContain('type="range"')
  expect(sliderSource).toContain('min="0"')
  expect(sliderSource).toContain('max="3"')
  expect(sliderSource).toContain('REASONING_EFFORT_LEVELS')
  expect(sliderSource).toContain('思考深度')
  expect(sliderSource).toContain('re-track-dot')
  expect(sliderSource).toContain('re-thumb')
  expect(sliderSource).toContain('serverThemeStyle')

  // StudioSelect renders the two-view slider slot in both desktop dropdown and mobile bottom sheet.
  expect(studioSelectSource.match(/name="slider"/g)?.length).toBe(2)
  expect(studioSelectSource).toContain('panelThemeStyle')

  // PC + Mobile model selectors in BotWorkspaceView, LeftCoordinatorPanel, and DshComposer wire the slider + parameter + server theme sync.
  expect(leftPanelSource).toContain('<ReasoningEffortSlider')
  expect(leftPanelSource).toContain('reasoningEffort:')
  expect(composerSource).toContain('<ReasoningEffortSlider')
  expect(composerSource).toContain('currentReasoningEffort')
  expect(composerSource).toContain(':accent-color="accentColor"')
  expect(sessionViewSource).toContain('serverThemeStyle(sessionBotColor.value)')
  expect(sessionViewSource).toContain(':accent-color="sessionBotColor"')
  expect(botViewSource.match(/<ReasoningEffortSlider/g)?.length).toBeGreaterThanOrEqual(6)
  expect(botViewSource).toContain('serverThemeStyle')
  expect(botViewSource).toContain(':accent-color="activeJoinedBot.botColor"')
  expect(botViewSource).toContain('reasoningEffort: effort')
  expect(botViewSource).toContain('mainReasoningEffort')
  expect(botViewSource).toContain('joinedBotReasoningEffort')
})

it('reads and saves the native default by provider and model through the same-origin chat API', async () => {
  const { requestNativeDefaultModel } = await import('../src/api/maisNativeChat.js')
  const current = { provider: 'first', model: 'shared-model' }
  const next = { provider: 'second', model: 'shared-model' }
  const data = { default: next, current, models: [{ ...current, label: 'First / Shared' }, { ...next, label: 'Second / Shared' }] }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(Response.json({ message: '未能确认默认模型是否保存，请刷新后查看。' }, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  try {
    const endpoint = 'https://mais.example.test/api/mais-bot/chat'
    const signal = new AbortController().signal
    await expect(requestNativeDefaultModel(endpoint, signal)).resolves.toEqual(data)
    await expect(requestNativeDefaultModel(endpoint, signal, next)).resolves.toEqual(data)
    expect(fetch).toHaveBeenLastCalledWith(`${endpoint}/default-model`, expect.objectContaining({
      method: 'PUT', credentials: 'same-origin', mode: 'same-origin', body: JSON.stringify(next), signal,
    }))
    await expect(requestNativeDefaultModel(endpoint, signal, next)).rejects.toThrow('未能确认默认模型是否保存')
    const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
    expect(source.slice(source.indexOf('class="bt-panel-body"'))).toContain('<MaisBotDefaultModelCard')
    expect(source).toContain(':deep(.mais-bot-default-model-card .bt-panel-card)')
    const cardSource = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MaisBotDefaultModelCard.vue'), 'utf8')
    expect(cardSource).toContain('mais-bot-default-model-card')
  } finally { vi.unstubAllGlobals() }
})
