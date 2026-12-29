import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const readSource = (rel: string) => readFile(resolve(process.cwd(), rel), 'utf8')

describe('外部 API Key 前端入口', () => {
  it('个人中心提供「外部 API Key」分区并渲染 ExternalApiKeyPanel', async () => {
    const page = await readSource('packages/web-ui/src/components/PersonalCenterPage.vue')
    expect(page).toContain("import ExternalApiKeyPanel from './ExternalApiKeyPanel.vue'")
    expect(page).toContain("'external-api'")
    expect(page).toContain("label: '外部 API Key', icon: 'key'")
    expect(page).toContain('<ExternalApiKeyPanel v-else-if="activeSection === \'external-api\'" />')
  })

  it('群聊桌面与移动端头部提供「外部 API」入口并传入当前 groupId', async () => {
    const view = await readSource('packages/web-ui/src/components/GroupChatView.vue')
    expect(view).toContain("import ExternalApiKeyPanel from './ExternalApiKeyPanel.vue'")
    expect(view).toContain('data-group-external-api')
    expect(view).toContain('data-group-external-api-mobile')
    expect(view).toContain('@click="externalApiOpen = true"')
    expect(view).toContain('v-if="externalApiOpen"')
    expect(view).toContain('<ExternalApiKeyPanel :initial-group-id="groupId" compact />')
  })

  it('面板展示一次性完整 Key、内联删除确认以及同步 /chat curl 示例和鉴权说明', async () => {
    const panel = await readSource('packages/web-ui/src/components/ExternalApiKeyPanel.vue')
    expect(panel).toContain('data-create-external-key')
    expect(panel).toContain('data-created-external-secret')
    expect(panel).toContain('完整 Key 只显示这一次')
    expect(panel).toContain('data-external-key-id="k.id"')
    expect(panel).toContain('confirmDeleteId === k.id')
    expect(panel).toContain('Authorization: Bearer')
    expect(panel).toContain('x-api-key')
    expect(panel).toContain('data-curl-example')
    expect(panel).toContain('min-h-48')
    expect(panel).toContain('text-xs sm:text-sm')
    expect(panel).toContain('max-w-5xl mx-auto flex flex-col gap-5')
    expect(panel).toContain('aria-label="示例接口 Base 地址"')
    expect(panel).toContain('`${window.location.origin}/mais-api`')
    expect(panel).toContain('/api/mais-bot/groups/')
    expect(panel).toContain('/chat')
    expect(panel).toContain('scopeKind')
  })
})

describe('hubStore 外部 API Key 方法', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('拉取、创建（刷新列表并返回一次性明文）和删除外部 API Key', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    let serverKeys = [{ id: 'eak_1', name: '脚本A', prefix: 'msk_aaa...', createdAt: '2026-12-29T00:00:00.000Z' }]
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ name: '脚本B' })
        const created = { id: 'eak_2', name: '脚本B', prefix: 'msk_bbb...', createdAt: '2026-12-29T01:00:00.000Z' }
        serverKeys = [created, ...serverKeys]
        return Response.json({ apiKey: 'msk_full_secret_value', key: created }, { status: 201 })
      }
      if (init?.method === 'DELETE') {
        serverKeys = serverKeys.filter(k => k.id !== 'eak_2')
        return Response.json({ ok: true })
      }
      expect(url).toBe('/api/external-api-keys')
      return Response.json({ available: true, keys: serverKeys })
    })
    vi.stubGlobal('fetch', fetchMock)
    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.fetchExternalApiKeys()
      expect(store.externalApiKeysAvailable).toBe(true)
      expect(store.externalApiKeys.map(k => k.id)).toEqual(['eak_1'])

      const created = await store.createExternalApiKey('脚本B')
      expect(created.apiKey).toBe('msk_full_secret_value')
      expect(store.externalApiKeys.map(k => k.id)).toEqual(['eak_2', 'eak_1'])

      await store.deleteExternalApiKey('eak_2')
      expect(store.externalApiKeys.map(k => k.id)).toEqual(['eak_1'])
      const deleteCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE')
      expect(deleteCall?.[0]).toBe('/api/external-api-keys/eak_2')
    } finally {
      disposePinia(pinia)
    }
  })
})
