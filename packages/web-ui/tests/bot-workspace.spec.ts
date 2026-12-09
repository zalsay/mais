import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import type { HubNodeInfo } from '@dsh-hub/protocol'
import type { MaisBotJoinedSession } from '../src/api/hubClient.js'
import type { HubSessionView } from '../src/types.js'
import { buildBotDisplayMessages, buildJoinedBotsList, formatCoordinatorThinkingLabel } from '../src/utils/botWorkspace.js'
import { effectiveBotColor } from '../src/utils/botCatalog.js'
import { useHubStore } from '../src/stores/hubStore.js'

function makeSession(overrides: Partial<HubSessionView> & { serverId: string; sessionId: string }): HubSessionView {
  return {
    key: `${overrides.serverId}::${overrides.sessionId}`,
    serverName: 'Node',
    updatedAt: 1000,
    running: false,
    blank: false,
    icon: 'code',
    category: 'DSH 会话',
    modelLabel: 'dsh-agent',
    summaryText: 'hello',
    stepLabel: '就绪',
    statusCategory: 'idle',
    queue: [],
    jobs: [],
    todos: [],
    messages: [],
    hasMoreHistory: false,
    historyLoaded: false,
    ...overrides,
  }
}

describe('buildJoinedBotsList', () => {
  it('strictly includes only sessions explicitly added to Mais Bot', () => {
    const nodes: HubNodeInfo[] = [
      { serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' },
      { serverId: 'n2', displayName: 'Muse-1', transport: 'reverse', status: 'offline' },
    ]
    const liveSessions: HubSessionView[] = [
      makeSession({
        serverId: 'n1',
        sessionId: 'joined-1',
        serverName: 'MacBook',
        title: '代码助手',
        summaryText: '刚修完单测',
        statusCategory: 'running',
        updatedAt: 5000,
      }),
      makeSession({
        serverId: 'n1',
        sessionId: 'unjoined-1',
        serverName: 'MacBook',
        title: '未加入会话',
        updatedAt: 9000,
      }),
    ]
    const joined: MaisBotJoinedSession[] = [
      {
        shareId: 's1',
        serverId: 'n1',
        sessionId: 'joined-1',
        label: 'old label',
        online: true,
        canSend: true,
        source: 'web',
      },
      {
        shareId: 's2',
        serverId: 'n2',
        sessionId: 'joined-2',
        label: '竹子',
        online: true,
        canSend: false,
        source: 'config',
      },
    ]

    const list = buildJoinedBotsList(
      joined,
      liveSessions,
      nodes,
      id => (id === 'n1' ? { botShape: 'whale', botColor: '#4D6BFE' } : {}),
    )

    expect(list.map(b => b.sessionId)).toEqual(['joined-1', 'joined-2'])
    expect(list[0]).toMatchObject({
      displayName: '代码助手',
      serverName: 'MacBook',
      previewText: '刚修完单测',
      statusCategory: 'running',
      online: true,
      canSend: true,
      botShape: 'whale',
      botColor: '#4D6BFE',
    })
    expect(list[1]).toMatchObject({
      displayName: '竹子',
      serverName: 'Muse-1',
      online: false,
      canSend: false,
      previewText: 'Muse-1 · 离线',
    })

    expect(buildJoinedBotsList(joined, liveSessions, nodes, () => ({}), '竹').map(b => b.sessionId)).toEqual([
      'joined-2',
    ])
  })

  it('wires TopHeader and App to render BotWorkspaceView sourced from store.maisBotSessions', async () => {
    const botView = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
    const header = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/TopHeader.vue'), 'utf8')
    const app = await readFile(resolve(process.cwd(), 'packages/web-ui/src/App.vue'), 'utf8')
    const canvas = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/AgentCardsCanvas.vue'), 'utf8')
    expect(botView).toContain('buildJoinedBotsList')
    expect(botView).toContain('store.maisBotSessions')
    expect(header).toContain('Bot 对话')
    expect(header.indexOf('Bot 对话')).toBeLessThan(header.indexOf('工作台'))
    expect(app).toContain("viewMode = ref<'workspace' | 'bot'>('bot')")
    expect(app).toContain('<BotWorkspaceView')
    expect(canvas).toContain('expandedServers = ref<Set<string>>(new Set())')
    expect(canvas).toContain('!expandedServers.value.has(serverId)')
    expect(botView).toContain('aria-label="返回主 Bot"')
    expect(botView).not.toContain('aria-label="打开 Bot 列表"')
    expect(botView).toMatch(/<span class="bt-tile-title">\s*<span class="bt-tile-star"/)
    expect(botView).toContain('<MaisBotThinkingPill')
    expect(botView).toContain('isJoinedBotsLoading')
    expect(botView).toContain('正在加载已加入的 Bot…')
    expect(botView).not.toContain('bt-row-preview')
    expect(canvas).toContain(':shape="group.botShape"')
    expect(botView).toContain('effectiveBotColor')
    expect(botView).toContain('botAccentStyle')
    expect(botView).toContain('mainThemeStyle')
    expect(botView).toContain('botStatusDotStyle')
    expect(botView).toContain('dsb-thought-label')
    expect(botView).toContain('is-shimmer')
    expect(botView).not.toContain('正在回复…')
    expect(botView).toMatch(/\.dsb-composer-input\s*\{\s*display:\s*flex;\s*align-items:\s*center;/)
    expect(botView).toMatch(/\.dsb-composer-input textarea\s*\{\s*display:\s*block;/)
    expect(botView).toContain('邀请更多Bot')
    expect(botView).not.toContain('通过卡片加入 Bot')
    expect(botView).toContain('aria-label="编辑重发"')
    expect(botView).toContain('aria-label="编辑并重发消息"')
    expect(botView).toContain('copyMessageText')
    const panel = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8')
    expect(panel).toContain('aria-label="编辑重发"')
    expect(panel).toContain('copyUserMessage')
    expect(botView).toContain('m.text.trim()')
    expect(botView).toContain('border-radius: 20px;')
    expect(botView).toMatch(/\.bt-astack \.bt-bubble\s*\{[\s\S]*background:\s*transparent;/)
    expect(canvas).toContain('aria-label="已加入 Mais Bot 的会话"')
  })

  it('uses slate grey color when a joined Bot server is offline', () => {
    expect(effectiveBotColor('green', true)).toBe('green')
    expect(effectiveBotColor('green', false)).toBe('gray')
    expect(effectiveBotColor(undefined, false)).toBe('gray')
  })

  it('formats live coordinator thinking labels from dispatched running workers', () => {
    const running = makeSession({
      serverId: 'n1',
      sessionId: 's1',
      serverName: 'MacBook',
      title: '代码分析',
      statusCategory: 'running',
    })
    expect(formatCoordinatorThinkingLabel([running], new Set(['n1::s1']))).toBe('正在协调 代码分析')
    expect(formatCoordinatorThinkingLabel([running], new Set())).toBe('Mais Bot 正在思考…')
    expect(formatCoordinatorThinkingLabel([], new Set(), '已请求取消')).toBe('已请求取消')
  })

  it('updates session models.current and modelLabel after selectModel resolves', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{ serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' }],
        })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{
            serverId: 'n1',
            serverName: 'MacBook',
            sessionId: 'joined-1',
            updatedAt: 5000,
            running: false,
            blank: false,
          }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
        if (body.method === 'session.history') {
          return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
        }
        if (body.method === 'session.models') {
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'deepseek', model: 'deepseek-chat' },
                routable: true,
                groups: [{
                  id: 'deepseek',
                  name: 'DeepSeek',
                  models: [
                    { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                  ],
                }],
              },
            },
          })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
        if (body.method === 'session.selectModel') {
          return Response.json({ result: { ok: true, value: {} } })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.refreshNodes()
      await store.openSession('n1', 'joined-1')
      expect(store.activeSession?.models?.current).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })

      await store.selectModel('deepseek', 'deepseek-reasoner', 'n1::joined-1')
      expect(store.activeSession?.models?.current).toEqual({
        provider: 'deepseek',
        model: 'deepseek-reasoner',
      })
      expect(store.activeSession?.modelLabel).toBe('deepseek-reasoner')
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('preserves reasoningEffort only when present/explicit, applies optimistic updates, and retries without inherited effort on rejection', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const rpcCalls: Array<{ method?: string; payload?: Record<string, unknown> }> = []
    let failWhenEffortPresent = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{ serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' }],
        })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{
            serverId: 'n1',
            serverName: 'MacBook',
            sessionId: 'joined-1',
            updatedAt: 5000,
            running: false,
            blank: false,
          }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; payload?: Record<string, unknown> }
        rpcCalls.push(body)
        if (body.method === 'session.history') {
          return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
        }
        if (body.method === 'session.models') {
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'deepseek', model: 'deepseek-chat' },
                routable: true,
                groups: [{
                  id: 'deepseek',
                  name: 'DeepSeek',
                  models: [
                    { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                  ],
                }],
              },
            },
          })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
        if (body.method === 'session.selectModel') {
          if (failWhenEffortPresent && body.payload?.reasoningEffort !== undefined) {
            return Response.json({ result: { ok: false, error: { code: -32000, message: 'unsupported reasoningEffort' } } })
          }
          return Response.json({ result: { ok: true, value: {} } })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.refreshNodes()
      await store.openSession('n1', 'joined-1')

      // 1. Unset reasoningEffort omits reasoningEffort on model switch, and updates optimistically
      const pending = store.selectModel('deepseek', 'deepseek-reasoner', 'n1::joined-1')
      expect(store.activeSession?.models?.current).toEqual({
        provider: 'deepseek',
        model: 'deepseek-reasoner',
      })
      expect(store.activeSession?.modelLabel).toBe('deepseek-reasoner')
      await pending

      // 2. Explicit effort sends reasoningEffort and updates current.reasoningEffort
      await store.selectModel('deepseek', 'deepseek-reasoner', 'n1::joined-1', 'xhigh')
      expect(store.activeSession?.models?.current.reasoningEffort).toBe('xhigh')

      // 3. Switching to a model that rejects inherited effort retries without reasoningEffort and clears stale effort
      failWhenEffortPresent = true
      await store.selectModel('deepseek', 'deepseek-chat', 'n1::joined-1')

      const selectPayloads = rpcCalls
        .filter(c => c.method === 'session.selectModel')
        .map(c => c.payload)
      expect(selectPayloads).toEqual([
        { sessionId: 'joined-1', provider: 'deepseek', model: 'deepseek-reasoner' },
        { sessionId: 'joined-1', provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'xhigh' },
        { sessionId: 'joined-1', provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'xhigh' },
        { sessionId: 'joined-1', provider: 'deepseek', model: 'deepseek-chat' },
      ])
      expect(store.activeSession?.models?.current).toEqual({
        provider: 'deepseek',
        model: 'deepseek-chat',
      })
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('rolls back optimistic model update when session.selectModel rejects', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{ serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' }],
        })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{
            serverId: 'n1',
            serverName: 'MacBook',
            sessionId: 'joined-1',
            updatedAt: 5000,
            running: false,
            blank: false,
          }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
        if (body.method === 'session.history') {
          return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
        }
        if (body.method === 'session.models') {
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
                routable: true,
                groups: [{
                  id: 'deepseek',
                  name: 'DeepSeek',
                  models: [
                    { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                  ],
                }],
              },
            },
          })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
        if (body.method === 'session.selectModel') {
          return Response.json({ result: { ok: false, error: { code: -32000, message: 'model unavailable' } } })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.refreshNodes()
      await store.openSession('n1', 'joined-1')
      await expect(
        store.selectModel('deepseek', 'deepseek-reasoner', 'n1::joined-1', 'xhigh'),
      ).rejects.toThrow('model unavailable')
      expect(store.activeSession?.models?.current).toEqual({
        provider: 'deepseek',
        model: 'deepseek-chat',
        reasoningEffort: 'medium',
      })
      expect(store.activeSession?.modelLabel).toBe('deepseek-chat')
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('merges consecutive assistant nodes into a single unified thought block per reply', () => {
    const tool = (id: string, status: 'running' | 'completed' = 'completed') => ({
      callId: id,
      name: `tool-${id}`,
      argumentsRaw: '{}',
      status,
    })
    const display = buildBotDisplayMessages([
      { id: 'u1', seq: 1, role: 'user', time: 1000, text: 'hello' },
      {
        id: 'a1',
        seq: 2,
        role: 'assistant',
        time: 1001,
        text: '   ',
        reasoning: '第一步分析',
        toolCalls: Array.from({ length: 18 }, (_, i) => tool(`c-${i}`)),
        isStreaming: false,
      },
      {
        id: 'a2',
        seq: 3,
        role: 'assistant',
        time: 1002,
        text: '最终回复内容',
        reasoning: '补充检查',
        toolCalls: [tool('c-18')],
        isStreaming: false,
      },
      { id: 'u2', seq: 4, role: 'user', time: 1003, text: 'next' },
      {
        id: 'a3',
        seq: 5,
        role: 'assistant',
        time: 1004,
        text: '阶段说明',
        reasoning: '第一阶段',
        toolCalls: [tool('d-1')],
        isStreaming: false,
      },
      {
        id: 'a4',
        seq: 6,
        role: 'assistant',
        time: 1005,
        text: '',
        reasoning: '继续思考中',
        toolCalls: [tool('d-2', 'running')],
        isStreaming: true,
      },
    ])

    expect(display).toHaveLength(4)
    expect(display[0]?.role).toBe('user')
    expect(display[1]).toMatchObject({
      id: 'a1',
      role: 'assistant',
      reasoning: '第一步分析\n\n补充检查',
      textParts: ['最终回复内容'],
      isStreaming: false,
      isThoughtStreaming: false,
    })
    if (display[1]?.role === 'assistant') {
      expect(display[1].toolCalls).toHaveLength(19)
    }
    expect(display[2]?.role).toBe('user')
    expect(display[3]).toMatchObject({
      id: 'a3',
      role: 'assistant',
      reasoning: '第一阶段\n\n继续思考中',
      textParts: ['阶段说明'],
      isStreaming: true,
      isThoughtStreaming: true,
    })
    if (display[3]?.role === 'assistant') {
      expect(display[3].toolCalls).toHaveLength(2)
    }
  })
})
