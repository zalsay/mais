import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'
import type { HubNodeInfo } from '@dsh-hub/protocol'
import type { MaisBotJoinedSession } from '../src/api/hubClient.js'
import type { HubSessionView } from '../src/types.js'
import { buildBotDisplayMessages, buildJoinedBotsList, buildRecentBotsList, extractLatestMessagePreview, formatCoordinatorThinkingLabel, formatRecentMessageTime, isJoinedBotHistoryLoading, isJoinedBotsListLoading, parseStoredRecentBots, resolveMentionAppearance, resolveSessionCardPreview, selectConnectionTargets, upsertRecentBotRecord } from '../src/utils/botWorkspace.js'
import { effectiveBotColor } from '../src/utils/botCatalog.js'
import { resolveSessionModelEfforts } from '../src/utils/reasoningEffort.js'
import { foldRawEventsToTimeline, useHubStore } from '../src/stores/hubStore.js'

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
    expect(app).toContain("viewMode = ref<'todos' | 'bot' | 'workspace'>('bot')")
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
    expect(panel).toContain('复制回复')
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

  it('marks offline outbox-capable bots as queueable only when sending is allowed', () => {
    const nodes: HubNodeInfo[] = [
      { serverId: 'muse', displayName: 'Muse', transport: 'reverse', status: 'offline', acceptsOfflinePrompts: true },
    ]
    const joined: MaisBotJoinedSession[] = [
      {
        shareId: 'writer',
        serverId: 'muse',
        sessionId: 'writable',
        label: '可发送',
        online: false,
        canSend: true,
        acceptsOfflinePrompts: true,
        source: 'web',
      },
      {
        shareId: 'reader',
        serverId: 'muse',
        sessionId: 'readonly',
        label: '只读',
        online: false,
        canSend: false,
        acceptsOfflinePrompts: true,
        source: 'web',
      },
    ]
    const list = buildJoinedBotsList(joined, [], nodes, () => ({}))
    expect(list.find(bot => bot.sessionId === 'writable')).toMatchObject({
      canSendOffline: true,
      previewText: 'Muse · 离线，可排队',
    })
    expect(list.find(bot => bot.sessionId === 'readonly')).toMatchObject({
      canSendOffline: false,
      previewText: 'Muse · 离线',
    })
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

describe('joined bot alias display & mention appearance', () => {
  it('prefers server alias over remote live session title and resolves @mentions by alias', () => {
    const nodes: HubNodeInfo[] = [
      { serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' },
    ]
    const liveSessions: HubSessionView[] = [
      makeSession({ serverId: 'n1', sessionId: 's-1', serverName: 'MacBook', title: '远端原名' }),
    ]
    const joined: MaisBotJoinedSession[] = [
      {
        shareId: 'web_1',
        serverId: 'n1',
        sessionId: 's-1',
        label: 'Mais Bot 别名',
        alias: 'Mais Bot 别名',
        online: true,
        canSend: true,
        source: 'web',
      },
    ]

    const list = buildJoinedBotsList(
      joined,
      liveSessions,
      nodes,
      () => ({ botShape: 'whale', botColor: '#4D6BFE' }),
    )
    expect(list[0]).toMatchObject({
      displayName: 'Mais Bot 别名',
      alias: 'Mais Bot 别名',
      originalTitle: '远端原名',
    })
    expect(resolveMentionAppearance(
      '@Mais Bot 别名',
      undefined,
      joined,
      liveSessions,
      () => ({ botShape: 'whale', botColor: '#4D6BFE' }),
    )).toEqual({
      label: '@Mais Bot 别名',
      botShape: 'whale',
      botColor: '#4D6BFE',
    })

    const reverted = buildJoinedBotsList(
      [{ ...joined[0]!, label: '远端原名', alias: undefined }],
      liveSessions,
      nodes,
      () => ({}),
    )
    expect(reverted[0]).toMatchObject({
      displayName: '远端原名',
      originalTitle: '远端原名',
    })
    expect(reverted[0]?.alias).toBeUndefined()
  })
})

describe('isJoinedBotHistoryLoading', () => {
  it('shows loading for an online joined Bot until history loads or errors', () => {
    expect(isJoinedBotHistoryLoading(undefined, undefined)).toBe(false)
    expect(isJoinedBotHistoryLoading({ online: true }, undefined)).toBe(true)
    expect(isJoinedBotHistoryLoading({ online: true }, undefined, '连接断开')).toBe(false)
    expect(isJoinedBotHistoryLoading({ online: false }, undefined)).toBe(false)
    expect(isJoinedBotHistoryLoading({ online: true }, { historyLoaded: false, historyLoading: true })).toBe(true)
    expect(isJoinedBotHistoryLoading({ online: true }, { historyLoaded: false, historyLoading: false })).toBe(true)
    expect(isJoinedBotHistoryLoading({ online: true }, { historyLoaded: true, historyLoading: false })).toBe(false)
    expect(isJoinedBotHistoryLoading({ online: true }, { historyLoaded: false, historyLoading: false, historyError: 'rpc failed' })).toBe(false)
  })
})

describe('selectConnectionTargets', () => {
  it('prioritizes joined Bot cards over duplicate server-grouped cards', () => {
    const picked = selectConnectionTargets(
      [
        { key: 'n1::s1', status: 'running', target: 'joined-s1' },
        { key: 'n2::s2', status: 'idle', target: 'joined-s2' },
      ],
      [
        { key: 'n1::s1', status: 'running', target: 'server-s1' },
        { key: 'n1::s3', status: 'pending', target: 'server-s3' },
      ],
    )
    expect(picked).toEqual([
      { key: 'n1::s1', status: 'running', target: 'joined-s1' },
      { key: 'n2::s2', status: 'idle', target: 'joined-s2' },
      { key: 'n1::s3', status: 'pending', target: 'server-s3' },
    ])

    expect(selectConnectionTargets(
      [],
      [{ key: 'n1::s1', status: 'idle', target: 'server-s1' }],
    )).toEqual([
      { key: 'n1::s1', status: 'idle', target: 'server-s1' },
    ])
  })

  it('deduplicates across recent, joined, and server target groups in priority order', () => {
    const picked = selectConnectionTargets(
      [{ key: 'n1::s1', status: 'running', target: 'recent-s1' }],
      [
        { key: 'n1::s1', status: 'running', target: 'joined-s1' },
        { key: 'n2::s2', status: 'idle', target: 'joined-s2' },
      ],
      [
        { key: 'n2::s2', status: 'idle', target: 'server-s2' },
        { key: 'n3::s3', status: 'pending', target: 'server-s3' },
      ],
    )
    expect(picked).toEqual([
      { key: 'n1::s1', status: 'running', target: 'recent-s1' },
      { key: 'n2::s2', status: 'idle', target: 'joined-s2' },
      { key: 'n3::s3', status: 'pending', target: 'server-s3' },
    ])
  })
})

describe('recent bots list', () => {
  it('parses, deduplicates, merges, orders, and caps stored recent bot records', () => {
    const parsed = parseStoredRecentBots([
      null,
      { serverId: ' ', sessionId: 's1', openedAt: 100 },
      { serverId: 'n1', sessionId: 's1', openedAt: 100, title: 'Old' },
      { serverId: 'n1', sessionId: 's1', openedAt: 200, title: 'New' },
      { serverId: 'n2', sessionId: 's2', openedAt: 150, title: 'Second' },
      { serverId: 'n3', sessionId: 's3', openedAt: -5 },
    ], 5)
    expect(parsed).toEqual([
      { serverId: 'n1', sessionId: 's1', openedAt: 200, title: 'New' },
      { serverId: 'n2', sessionId: 's2', openedAt: 150, title: 'Second' },
    ])

    let list = upsertRecentBotRecord([], { serverId: 'n1', sessionId: 's1', title: 'Alpha', cwd: '/repo', openedAt: 100 }, 2)
    list = upsertRecentBotRecord(list, { serverId: 'n2', sessionId: 's2', title: 'Beta', openedAt: 200 }, 2)
    list = upsertRecentBotRecord(list, { serverId: 'n1', sessionId: 's1', summaryText: 'Latest preview', openedAt: 300 }, 2)
    expect(list).toEqual([
      { serverId: 'n1', sessionId: 's1', title: 'Alpha', cwd: '/repo', summaryText: 'Latest preview', openedAt: 300 },
      { serverId: 'n2', sessionId: 's2', title: 'Beta', openedAt: 200 },
    ])

    list = upsertRecentBotRecord(list, { serverId: 'n3', sessionId: 's3', title: 'Gamma', openedAt: 400 }, 2)
    expect(list.map(item => item.sessionId)).toEqual(['s3', 's1'])
  })

  it('enriches recent bots from live sessions, joined bots, and nodes while filtering invalid entries', () => {
    const nodes: HubNodeInfo[] = [
      { serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' },
      { serverId: 'n2', displayName: 'Mini', transport: 'reverse', status: 'offline' },
    ]
    const joined: MaisBotJoinedSession[] = [
      {
        shareId: 'sh-1',
        serverId: 'n1',
        sessionId: 's1',
        label: '原会话标题',
        alias: '代码助手',
        online: true,
        canSend: false,
        source: 'web',
      },
    ]
    const liveSessions: HubSessionView[] = [
      makeSession({
        serverId: 'n1',
        sessionId: 's1',
        serverName: 'MacBook',
        title: '原会话标题',
        statusCategory: 'running',
        lastMessageText: '已完成重构',
      }),
      makeSession({
        serverId: 'n1',
        sessionId: 'sub-1',
        origin: 'subagent',
        parentSessionId: 's1',
      }),
    ]
    const records = [
      { serverId: 'n1', sessionId: 's1', openedAt: 500 },
      { serverId: 'n2', sessionId: 's2', openedAt: 400, title: '离线会话', summaryText: '缓存摘要' },
      { serverId: 'n1', sessionId: 'sub-1', openedAt: 300, title: 'Subagent' },
      { serverId: 'n1', sessionId: 'deleted', openedAt: 200, title: '已删除' },
      { serverId: 'missing', sessionId: 's9', openedAt: 100, title: '缺失节点' },
    ]

    const result = buildRecentBotsList(
      records,
      liveSessions,
      joined,
      nodes,
      serverId => ({ botShape: serverId === 'n1' ? 'whale' : 'bot', botColor: '#4D6BFE' }),
      {
        hideMissingNodes: true,
        loadedServerIds: new Set(['n1']),
      },
    )

    expect(result).toHaveLength(2)
    expect(result[0]).toMatchObject({
      key: 'n1::s1',
      displayName: '代码助手',
      originalTitle: '原会话标题',
      serverName: 'MacBook',
      statusCategory: 'running',
      online: true,
      isJoined: true,
      canSend: false,
      lastMessageText: '已完成重构',
      botShape: 'whale',
    })
    expect(result[1]).toMatchObject({
      key: 'n2::s2',
      displayName: '离线会话',
      serverName: 'Mini',
      online: false,
      isJoined: false,
      summaryText: '缓存摘要',
    })
  })

  it('places the recent bots section above joined bots in AgentCardsCanvas and routes card clicks through openBotCard', async () => {
    const canvas = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/AgentCardsCanvas.vue'), 'utf8')
    const recentIdx = canvas.indexOf('aria-label="最近进入对话的 Bot"')
    const joinedIdx = canvas.indexOf('aria-label="已加入 Mais Bot 的会话"')
    expect(recentIdx).toBeGreaterThan(-1)
    expect(joinedIdx).toBeGreaterThan(recentIdx)
    expect(canvas).toContain('aria-label="清空最近列表"')
    expect(canvas).toContain('从最近移除')
    const template = canvas.slice(canvas.indexOf('<template>'))
    expect(template).toContain('openBotCard(')
    expect(template).not.toContain('store.openSession(')
  })

  it('syncs recent bots across devices via /api/mais-bot/recent-bots with per-user isolation and offline open support', async () => {
    const deviceAStorage = new Map<string, string>()
    const deviceBStorage = new Map<string, string>()
    let activeStorage = deviceAStorage
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => activeStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { activeStorage.set(k, v) },
      removeItem: (k: string) => { activeStorage.delete(k) },
    })
    vi.stubGlobal('location', new URL('https://hub.test/'))
    vi.stubGlobal('WebSocket', class extends EventTarget { close() {} })

    const serverRecentByUser = new Map<string, Array<Record<string, unknown>>>()
    let currentUsername = 'alice'
    const getServerItems = (user: string) => [...(serverRecentByUser.get(user) ?? [])]
      .sort((a, b) => Number(b['openedAt']) - Number(a['openedAt']))

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, 'https://hub.test')
      const path = parsed.pathname
      if (path === '/api/auth/status') {
        return Response.json({
          userAuthEnabled: true,
          user: { username: currentUsername, displayName: currentUsername, role: 'user', createdAt: '1', updatedAt: '1' },
        })
      }
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{ serverId: 'offline-node', displayName: 'Offline Box', transport: 'reverse', status: 'offline' }],
        })
      }
      if (path === '/api/mais-bot/sessions') return Response.json({ sessions: [] })
      if (path === '/api/mais-bot/mention-history') return Response.json({ items: [] })
      if (path === '/api/mais-bot/models') return Response.json({ configured: false, models: [] })
      if (path === '/api/mais-bot/recent-bots') {
        const method = init?.method ?? 'GET'
        if (method === 'GET') {
          return Response.json({ items: getServerItems(currentUsername) })
        }
        if (method === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          const list = serverRecentByUser.get(currentUsername) ?? []
          const idx = list.findIndex(item => item['serverId'] === body['serverId'] && item['sessionId'] === body['sessionId'])
          if (idx >= 0) {
            const prev = list[idx]!
            list[idx] = { ...prev, ...body, openedAt: Math.max(Number(prev['openedAt']), Number(body['openedAt'])) }
          } else {
            list.push(body)
          }
          serverRecentByUser.set(currentUsername, list)
          return Response.json({ items: getServerItems(currentUsername) })
        }
        if (method === 'DELETE') {
          const serverId = parsed.searchParams.get('serverId')
          const sessionId = parsed.searchParams.get('sessionId')
          if (!serverId && !sessionId) {
            serverRecentByUser.set(currentUsername, [])
          } else {
            const filtered = (serverRecentByUser.get(currentUsername) ?? [])
              .filter(item => !(item['serverId'] === serverId && item['sessionId'] === sessionId))
            serverRecentByUser.set(currentUsername, filtered)
          }
          return Response.json({ items: getServerItems(currentUsername) })
        }
      }
      if (path === '/api/sessions') return Response.json({ items: [], errors: [] })
      throw new Error(`Unexpected fetch: ${url}`)
    }))

    const piniaA = createPinia()
    const piniaB = createPinia()
    try {
      // Device A records a recent bot and opens it offline
      activeStorage = deviceAStorage
      const storeA = useHubStore(piniaA)
      await storeA.connectHub()
      storeA.recordRecentBot({ serverId: 'offline-node', sessionId: 's-off', title: '离线任务', cwd: '/work', openedAt: 1000 })
      storeA.recordRecentBot({ serverId: 'offline-node', sessionId: 's-two', title: '第二任务', openedAt: 2000 })
      await vi.waitFor(() => expect(serverRecentByUser.get('alice')).toHaveLength(2))

      await storeA.openSession('offline-node', 's-off')
      expect(storeA.activeSession).toMatchObject({
        serverId: 'offline-node',
        sessionId: 's-off',
        serverName: 'Offline Box',
        title: '离线任务',
      })

      // Device B has empty localStorage and hydrates from the server
      activeStorage = deviceBStorage
      const storeB = useHubStore(piniaB)
      await storeB.connectHub()
      await vi.waitFor(() => expect(storeB.recentBots.map(b => b.sessionId)).toEqual(['s-two', 's-off']))

      // Device A removes one item -> Device B refreshes and does not resurrect it
      activeStorage = deviceAStorage
      storeA.removeRecentBot('offline-node::s-off')
      await vi.waitFor(() => expect(serverRecentByUser.get('alice')).toHaveLength(1))

      activeStorage = deviceBStorage
      await storeB.refreshRecentBotsFromServer()
      expect(storeB.recentBots.map(b => b.sessionId)).toEqual(['s-two'])

      // Device A clears all -> Device B refreshes and becomes empty
      activeStorage = deviceAStorage
      storeA.clearRecentBots()
      await vi.waitFor(() => expect(serverRecentByUser.get('alice')).toEqual([]))

      activeStorage = deviceBStorage
      await storeB.refreshRecentBotsFromServer()
      expect(storeB.recentBots).toEqual([])

      // Different user sees an empty recent list
      activeStorage = deviceAStorage
      storeA.recordRecentBot({ serverId: 'offline-node', sessionId: 'alice-only', title: 'Alice', openedAt: 3000 })
      await vi.waitFor(() => expect(serverRecentByUser.get('alice')).toHaveLength(1))

      currentUsername = 'bob'
      await storeB.connectHub()
      await vi.waitFor(() => expect(storeB.recentBots).toEqual([]))
    } finally {
      disposePinia(piniaA)
      disposePinia(piniaB)
      vi.unstubAllGlobals()
    }
  })
})

describe('session card latest message preview & time', () => {
  it('extracts latest user/assistant message text or attachment fallback', () => {
    const picked = extractLatestMessagePreview([
      { role: 'user', text: '旧问题', time: 1000 },
      { role: 'assistant', text: '  已完成\n多行  验证  ', time: 2000 },
    ])
    expect(picked).toEqual({ text: '已完成 多行 验证', time: 2000 })

    expect(extractLatestMessagePreview([
      { role: 'user', text: '', time: 3000, attachments: [{ kind: 'image', name: 'a.png', mimeType: 'image/png', size: 10 }] },
    ])).toEqual({ text: '[图片]', time: 3000 })
  })

  it('filters out cwd fallback in resolveSessionCardPreview and formats recent timestamps', () => {
    expect(resolveSessionCardPreview({
      summaryText: '工作目录：/Users/sisu/Documents/dev/rv-agent-hardness',
      lastMessageText: '刚修完测试并验证通过',
    })).toBe('刚修完测试并验证通过')

    expect(resolveSessionCardPreview({
      summaryText: '工作目录：/Users/sisu/Documents/dev/rv-agent-hardness',
    }, { loading: true })).toBe('读取最近对话…')

    expect(resolveSessionCardPreview({
      summaryText: '工作目录：/Users/sisu/Documents/dev/rv-agent-hardness',
    }, { online: false })).toBe('暂无最近对话记录')

    expect(resolveSessionCardPreview({
      summaryText: '工作目录：/Users/sisu/Documents/dev/rv-agent-hardness',
    })).toBe('暂无对话内容')

    const now = new Date(2026, 11, 9, 14, 30).getTime()
    expect(formatRecentMessageTime(new Date(2026, 11, 9, 9, 5).getTime(), now)).toBe('09:05')
    expect(formatRecentMessageTime(new Date(2026, 11, 8, 21, 15).getTime(), now)).toBe('12-08 21:15')
    expect(formatRecentMessageTime(new Date(2025, 4, 3, 10, 0).getTime(), now)).toBe('2025-05-03')
    expect(formatRecentMessageTime(0, now)).toBe('')
  })
})

describe('isJoinedBotsListLoading', () => {
  it('stays loading during initial hydration and stops on completion or error', () => {
    expect(isJoinedBotsListLoading({
      hydrated: false,
      joinedCount: 0,
      sessionsLoading: true,
      accessAvailable: null,
    })).toBe(true)

    expect(isJoinedBotsListLoading({
      hydrated: false,
      joinedCount: 6,
      sessionsLoading: false,
      accessAvailable: true,
    })).toBe(true)

    expect(isJoinedBotsListLoading({
      hydrated: false,
      joinedCount: 0,
      sessionsLoading: false,
      accessAvailable: false,
    })).toBe(false)

    expect(isJoinedBotsListLoading({
      hydrated: false,
      joinedCount: 0,
      sessionsLoading: false,
      accessAvailable: null,
      connectionError: 'network down',
    })).toBe(false)

    expect(isJoinedBotsListLoading({
      hydrated: true,
      joinedCount: 6,
      sessionsLoading: true,
      accessAvailable: true,
    })).toBe(false)

    expect(isJoinedBotsListLoading({
      hydrated: true,
      joinedCount: 0,
      sessionsLoading: true,
      accessAvailable: true,
    })).toBe(true)

    expect(isJoinedBotsListLoading({
      hydrated: true,
      joinedCount: 0,
      sessionsLoading: false,
      accessAvailable: true,
    })).toBe(false)
  })

  it('offers copy name before rename in the sidebar row menu', async () => {
    const view = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
    const menu = view.slice(view.indexOf('v-if="activeSideMenuBot && sideMenuPos"'))
    expect(menu).toMatch(/copySideBotName\(activeSideMenuBot\)[\s\S]*?复制 Bot 名称[\s\S]*?重命名 Bot/)
    expect(view).toContain('await navigator.clipboard.writeText(bot.displayName)')
  })

  it('listens for outside pointerdown during capture and removes the same listener', async () => {
    const view = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
    expect(view).toContain("document.addEventListener('pointerdown', handleOutsidePointerDown, true)")
    expect(view).toContain("document.removeEventListener('pointerdown', handleOutsidePointerDown, true)")
  })

  it('renders sidebar row ··· dropdown outside overflow/transform stacking contexts using fixed positioning', async () => {
    const botView = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
    expect(botView).toContain('data-side-row-menu')
    expect(botView).toContain('bt-row-dropdown--fixed')
    expect(botView).toContain('<div class="bt-list" @scroll="closeSideMenu">')
    expect(botView).toMatch(/\.bt-row-dropdown--fixed\s*\{[\s\S]*position:\s*fixed;[\s\S]*z-index:\s*60;/)
  })

  it('renders message timestamps before copy/edit buttons for both main and joined Bots', async () => {
    const [botView, leftPanel] = await Promise.all([
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8'),
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/LeftCoordinatorPanel.vue'), 'utf8'),
    ])
    const timeMatches = botView.match(/class="bt-msg-time">\{\{ formatMessageTime\(m\.time\) \}\}/g) ?? []
    expect(timeMatches).toHaveLength(4)
    expect(botView).toMatch(/class="bt-urow-actions">[\s\S]*?bt-msg-time[\s\S]*?copyMessageText\(m\.id, m\.text\)/)
    expect(botView).toMatch(/class="bt-msg-actions">[\s\S]*?bt-msg-time[\s\S]*?copyMessageText\(m\.id, m\.text\)/)
    expect(botView).toMatch(/class="bt-msg-actions"\s*>[\s\S]*?bt-msg-time[\s\S]*?copyMessageText\(m\.id, m\.textParts\.join/)

    const leftTimeMatches = leftPanel.match(/formatRecentMessageTime\(msg\.time\)/g) ?? []
    expect(leftTimeMatches.length).toBeGreaterThanOrEqual(4)
  })
})

describe('DSH per-session model projection & catalog effort resolution', () => {
  it('prefers Typert session/projections modelSelection over stale catalog.default in openSession and refreshSessionModels', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const typertCalls: Array<{ endpoint?: string; args?: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{
            serverId: 'n1',
            displayName: 'MacBook',
            transport: 'reverse',
            status: 'online',
            dshCapabilities: { hasTypertGateway: true },
          }],
        })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{
            serverId: 'n1',
            serverName: 'MacBook',
            sessionId: 'joined-proj',
            updatedAt: 5000,
            running: false,
            blank: false,
          }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/typert') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { endpoint?: string; args?: Record<string, unknown> }
        typertCalls.push(body)
        if (body.endpoint === 'goals/get') {
          return Response.json({ ok: true, value: null })
        }
        if (body.endpoint === 'session/projections') {
          return Response.json({
            ok: true,
            value: {
              values: {
                modelSelection: {
                  lastUsed: { provider: 'sub', model: 'deepseek-v4.1-flash' },
                  next: { provider: 'sub-claude', model: 'claude-sonnet-4-6', reasoningEffort: 'high' },
                },
              },
            },
          })
        }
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
                current: { provider: 'sub', model: 'deepseek-v4.1-flash' },
                routable: true,
                groups: [{
                  id: 'sub-claude',
                  name: 'Claude',
                  models: [{
                    id: 'claude-sonnet-4-6',
                    name: 'Claude Sonnet 4.6',
                    reasoning: {
                      defaultEffort: 'medium',
                      efforts: [
                        { id: 'low', name: 'Low' },
                        { id: 'medium', name: 'Medium' },
                        { id: 'high', name: 'High' },
                      ],
                    },
                  }],
                }],
              },
            },
          })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.refreshNodes()
      await store.openSession('n1', 'joined-proj')
      expect(typertCalls).toContainEqual({
        endpoint: 'session/projections',
        args: { request: { sessionId: 'joined-proj' } },
      })
      expect(store.activeSession?.models?.current).toEqual({
        provider: 'sub-claude',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
      })
      expect(store.activeSession?.modelLabel).toBe('claude-sonnet-4-6')

      await store.refreshSessionModels('n1', 'joined-proj')
      expect(store.activeSession?.models?.current).toEqual({
        provider: 'sub-claude',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'high',
      })
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('folds model/selection and request/header from history and live downlink events when Typert is unavailable', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
    let stream: EventTarget | undefined
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor() { super(); stream = this }
      close() {}
    })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/auth/status') return Response.json({ userAuthEnabled: false })
      if (path === '/api/mais-bot/native-web') return new Response(null, { status: 404 })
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
            sessionId: 'joined-hist',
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
          return Response.json({
            result: {
              ok: true,
              value: {
                hasMore: false,
                events: [
                  {
                    event: {
                      seq: 1,
                      time: 100,
                      type: 'request/header',
                      data: { header: { config: { provider: 'sub', model: 'gpt-6.2-sol', reasoningEffort: 'medium' } } },
                    },
                  },
                ],
              },
            },
          })
        }
        if (body.method === 'session.models') {
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'sub', model: 'deepseek-v4.1-flash' },
                routable: true,
                groups: [{ id: 'sub', name: 'Sub', models: [{ id: 'deepseek-v4.1-flash', name: 'Flash' }, { id: 'gpt-6.2-sol', name: 'GPT' }] }],
              },
            },
          })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.connectHub()
      await store.openSession('n1', 'joined-hist')
      expect(store.activeSession?.models?.current).toEqual({
        provider: 'sub',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'medium',
      })
      expect(store.activeSession?.modelLabel).toBe('gpt-6.2-sol')

      stream?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          serverId: 'n1',
          channel: 'mux',
          frame: {
            type: 'session/event',
            sessionId: 'joined-hist',
            event: {
              seq: 2,
              time: 200,
              type: 'model/selection',
              data: { provider: 'sub', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
            },
          },
        }),
      }))

      expect(store.activeSession?.models?.current).toEqual({
        provider: 'sub',
        model: 'deepseek-v4.1-flash',
        reasoningEffort: 'high',
      })
      expect(store.activeSession?.modelLabel).toBe('deepseek-v4.1-flash')
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('filters catalog reasoning efforts and avoids sending unsupported xhigh when switching models', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const selectPayloads: Array<Record<string, unknown>> = []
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
            sessionId: 'joined-cat',
            updatedAt: 5000,
            running: false,
            blank: false,
          }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; payload?: Record<string, unknown> }
        if (body.method === 'session.history') {
          return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
        }
        if (body.method === 'session.models') {
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'openai', model: 'gpt-pro', reasoningEffort: 'xhigh' },
                routable: true,
                groups: [
                  {
                    id: 'openai',
                    name: 'OpenAI',
                    models: [{
                      id: 'gpt-pro',
                      name: 'GPT Pro',
                      reasoning: {
                        defaultEffort: 'high',
                        efforts: [
                          { id: 'low', name: 'Low' },
                          { id: 'medium', name: 'Medium' },
                          { id: 'high', name: 'High' },
                          { id: 'xhigh', name: 'Extra High' },
                        ],
                      },
                    }],
                  },
                  {
                    id: 'sub',
                    name: 'Sub',
                    models: [{
                      id: 'deepseek-v4.1-flash',
                      name: 'DeepSeek Flash',
                      reasoning: {
                        defaultEffort: 'medium',
                        efforts: [
                          { id: 'low', name: 'Low' },
                          { id: 'medium', name: 'Medium' },
                          { id: 'high', name: 'High' },
                        ],
                      },
                    }],
                  },
                ],
              },
            },
          })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
        if (body.method === 'session.selectModel') {
          selectPayloads.push(body.payload ?? {})
          return Response.json({ result: { ok: true, value: {} } })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.refreshNodes()
      await store.openSession('n1', 'joined-cat')

      await store.selectModel('sub', 'deepseek-v4.1-flash', 'n1::joined-cat')
      expect(selectPayloads).toEqual([
        { sessionId: 'joined-cat', provider: 'sub', model: 'deepseek-v4.1-flash', reasoningEffort: 'medium' },
      ])
      expect(resolveSessionModelEfforts(store.activeSession?.models)).toEqual({
        efforts: [
          { id: 'low', name: '低' },
          { id: 'medium', name: '中' },
          { id: 'high', name: '高' },
        ],
        value: 'medium',
        sliderAvailable: true,
      })
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('hides effort slider when catalog declares empty efforts and applies res.models returned by session.selectModel', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const selectPayloads: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{ serverId: 'acp-1', displayName: 'Codex ACP', transport: 'reverse', status: 'online' }],
        })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{
            serverId: 'acp-1',
            serverName: 'Codex ACP',
            sessionId: 'acp-s1',
            updatedAt: 5000,
            running: false,
            blank: false,
          }],
          errors: [],
        })
      }
      if (path === '/api/nodes/acp-1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; payload?: Record<string, unknown> }
        if (body.method === 'session.history') {
          return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
        }
        if (body.method === 'session.models') {
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'acp', model: 'fast', reasoningEffort: 'high' },
                routable: true,
                groups: [{
                  id: 'acp',
                  name: 'Codex ACP',
                  models: [
                    { id: 'fast', name: 'Fast', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] } },
                    { id: 'basic', name: 'Basic', reasoning: { efforts: [] } },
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
          selectPayloads.push(body.payload ?? {})
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'acp', model: 'basic' },
                models: {
                  current: { provider: 'acp', model: 'basic' },
                  routable: true,
                  groups: [{
                    id: 'acp',
                    name: 'Codex ACP',
                    models: [
                      { id: 'fast', name: 'Fast', reasoning: { efforts: [] } },
                      { id: 'basic', name: 'Basic', reasoning: { efforts: [] } },
                    ],
                  }],
                },
              },
            },
          })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.refreshNodes()
      await store.openSession('acp-1', 'acp-s1')

      await store.selectModel('acp', 'basic', 'acp-1::acp-s1')
      expect(selectPayloads).toEqual([
        { sessionId: 'acp-s1', provider: 'acp', model: 'basic' },
      ])
      expect(resolveSessionModelEfforts(store.activeSession?.models)).toEqual({
        efforts: [],
        value: '',
        sliderAvailable: false,
      })
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('supports DSH userQuestions projection recovery, array respondQuestion, Typert fallback, cancelQuestion, and question-reply folding', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
    let stream: EventTarget | undefined
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor() { super(); stream = this }
      close() {}
    })
    const respondCalls: unknown[] = []
    const typertCalls: unknown[] = []
    let respondAccepted = true

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/auth/status') return Response.json({ userAuthEnabled: false })
      if (path === '/api/mais-bot/native-web') return new Response(null, { status: 404 })
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{
            serverId: 'n1',
            displayName: 'MacBook',
            transport: 'reverse',
            status: 'online',
            dshCapabilities: { hasTypertGateway: true },
          }],
        })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{
            serverId: 'n1',
            serverName: 'MacBook',
            sessionId: 's-uq',
            updatedAt: 5000,
            running: true,
            blank: false,
          }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/typert') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { endpoint?: string; args?: Record<string, unknown> }
        typertCalls.push(body)
        if (body.endpoint === 'session/projections') {
          return Response.json({
            ok: true,
            value: {
              values: {
                userQuestions: {
                  active: [{
                    callId: 'call-uq-1',
                    state: 'continued',
                    questions: [
                      { id: 'q1', question: '选择部署方式？', options: [{ label: 'Docker (recommended)' }, { label: 'Native' }] },
                      { id: 'q2', question: '补充备注' },
                    ],
                  }],
                },
              },
            },
          })
        }
        if (body.endpoint === 'userQuestions/answer') {
          return Response.json({ ok: true, value: true })
        }
        return Response.json({ ok: true, value: null })
      }
      if (path === '/api/nodes/n1/respond') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        respondCalls.push(body)
        return Response.json({ accepted: respondAccepted })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
        if (body.method === 'session.history') {
          return Response.json({
            result: {
              ok: true,
              value: {
                hasMore: false,
                events: [
                  {
                    event: {
                      seq: 1,
                      time: 1000,
                      type: 'tool/call',
                      data: {
                        callId: 'call-hist-1',
                        name: 'ask_user_question',
                        arguments: JSON.stringify({
                          questions: [{ id: 'style', question: '偏好风格？' }],
                        }),
                      },
                    },
                  },
                  {
                    event: {
                      seq: 2,
                      time: 1001,
                      type: 'user/message',
                      data: {
                        source: { kind: 'user-question-reply', callId: 'call-hist-1', outcome: 'answered' },
                        content: [{
                          type: 'text',
                          text: JSON.stringify({
                            kind: 'answer_to_pending_question',
                            answers: [{ id: 'style', selected: ['极简'] }],
                          }),
                        }],
                      },
                    },
                  },
                ],
              },
            },
          })
        }
        if (body.method === 'session.models') {
          return Response.json({
            result: {
              ok: true,
              value: {
                current: { provider: 'sub', model: 'deepseek' },
                routable: true,
                groups: [],
              },
            },
          })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.connectHub()
      await store.openSession('n1', 's-uq')

      // 1. Folded user-question-reply appears cleanly in timeline
      expect(store.activeSession?.messages.some(m => m.role === 'user' && m.text.includes('偏好风格？：极简'))).toBe(true)

      // 2. Continued question recovered from projections submits via Typert userQuestions/answer
      expect(store.activeSession?.pendingQuestion).toMatchObject({
        callId: 'call-uq-1',
        state: 'continued',
      })
      await store.respondQuestion([{ id: 'q1', selected: ['Docker (recommended)'] }])
      expect(typertCalls).toContainEqual({
        endpoint: 'userQuestions/answer',
        args: {
          agentId: 's-uq',
          callId: 'call-uq-1',
          answer: {
            answers: [
              { id: 'q1', selected: ['Docker (recommended)'] },
              { id: 'q2', selected: [] },
            ],
          },
        },
      })
      expect(store.activeSession?.pendingQuestion).toBeUndefined()

      // 3. Live open question falls back to Typert if /respond returns { accepted: false }
      stream?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          serverId: 'n1',
          channel: 'mux',
          rpcId: 'rpc-live-q1',
          frame: {
            type: 'question/requested',
            sessionId: 's-uq',
            callId: 'call-uq-2',
            questions: [{ id: 'q1', question: '确认继续？' }],
          },
        }),
      }))
      respondAccepted = false
      await store.respondQuestion([{ id: 'q1', selected: ['是'] }])
      expect(respondCalls).toContainEqual({
        rpcId: 'rpc-live-q1',
        kind: 'question',
        payload: {
          sessionId: 's-uq',
          callId: 'call-uq-2',
          answer: { answers: [{ id: 'q1', selected: ['是'] }] },
        },
      })
      expect(typertCalls).toContainEqual({
        endpoint: 'userQuestions/answer',
        args: {
          agentId: 's-uq',
          callId: 'call-uq-2',
          answer: { answers: [{ id: 'q1', selected: ['是'] }] },
        },
      })

      // 4. Stale question/resolved for old rpcId does not clobber a newly continued question
      stream?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          serverId: 'n1',
          channel: 'mux',
          rpcId: 'rpc-other',
          frame: {
            type: 'session/projection',
            sessionId: 's-uq',
            key: 'userQuestions',
            value: {
              active: [{
                callId: 'call-uq-3',
                state: 'continued',
                questions: [{ id: 'q1', question: '继续？' }],
              }],
            },
          },
        }),
      }))
      stream?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          serverId: 'n1',
          channel: 'mux',
          rpcId: 'rpc-live-q1',
          frame: { type: 'question/resolved', sessionId: 's-uq', callId: 'call-uq-3' },
        }),
      }))
      expect(store.activeSession?.pendingQuestion?.callId).toBe('call-uq-3')

      // 5. cancelQuestion sends cancelled: true for open question and clears locally
      stream?.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({
          serverId: 'n1',
          channel: 'mux',
          rpcId: 'rpc-live-cancel',
          frame: {
            type: 'question/requested',
            sessionId: 's-uq',
            callId: 'call-uq-4',
            questions: [{ id: 'q1', question: '取消测试' }],
          },
        }),
      }))
      respondAccepted = true
      await store.cancelQuestion()
      expect(respondCalls).toContainEqual({
        rpcId: 'rpc-live-cancel',
        kind: 'question',
        payload: { sessionId: 's-uq', callId: 'call-uq-4', cancelled: true },
      })
      expect(store.activeSession?.pendingQuestion).toBeUndefined()

      // 6. Both SessionChatView and BotWorkspaceView dock MaisInteractionCards with DSH native ask-user controls
      const [cardsSrc, sessionViewSrc, botViewSrc] = await Promise.all([
        readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MaisInteractionCards.vue'), 'utf8'),
        readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8'),
        readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8'),
      ])
      expect(cardsSrc).toContain('计划待审')
      expect(cardsSrc).toContain('同意执行')
      expect(cardsSrc).toContain('已继续工作，仍可回答')
      expect(cardsSrc).toContain('skipCurrent')
      expect(sessionViewSrc).toContain('<MaisInteractionCards')
      expect(sessionViewSrc).toContain('store.cancelQuestion')
      expect(botViewSrc).toContain('cancelJoinedQuestion')

      // Ensure foldRawEventsToTimeline is referenced meaningfully
      expect(foldRawEventsToTimeline([], false).messages).toEqual([])
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })

  it('folds DSH attachmentRef, tool/result, and deliverables/presented images across timeline and Bot display messages', async () => {
    const mediaCtx = {
      baseUrl: 'https://hub.example.test',
      token: 'tok-img',
      serverId: 'n1',
      sessionId: 's-img',
    }
    const folded = foldRawEventsToTimeline([
      {
        event: {
          seq: 1,
          time: 1000,
          type: 'user/message',
          data: {
            source: { kind: 'user' },
            content: [
              { type: 'text', text: '分析这张图' },
              {
                type: 'image',
                attachment: { attachmentId: 'att-user-1', mediaType: 'image/png', bytes: 2048, width: 100, height: 80, name: 'input.png' },
              },
            ],
          },
        },
      },
      {
        event: {
          seq: 2,
          time: 1010,
          type: 'tool/call',
          data: { callId: 'call-read-img', name: 'read_image', arguments: '{"file_path":"/workspace/shot.png"}' },
        },
      },
      {
        event: {
          seq: 3,
          time: 1020,
          type: 'tool/result',
          data: {
            message: {
              source: { kind: 'tool', callId: 'call-read-img' },
              content: [{
                type: 'tool-result',
                toolCallId: 'call-read-img',
                content: [
                  { type: 'text', text: '<path>/workspace/shot.png</path>\n<type>image</type>\n<content>\nimage/png\n</content>' },
                  { type: 'image', attachment: { attachmentId: 'att-tool-1', mediaType: 'image/png', bytes: 4096, width: 400, height: 300, name: 'shot.png' } },
                ],
              }],
            },
          },
        },
      },
      {
        event: {
          seq: 4,
          time: 1030,
          type: 'deliverables/presented',
          data: {
            turn: 1,
            callId: 'call-present-1',
            files: [
              { path: '/workspace/out/result.webp', description: '生成结果图' },
              { path: '/workspace/out/readme.md', description: '文本说明' },
            ],
          },
        },
      },
      {
        event: {
          seq: 5,
          time: 1040,
          type: 'assistant/message',
          data: {
            message: {
              content: [{ type: 'text', text: '处理完成，见上方图片。' }],
            },
          },
        },
      },
    ], false, mediaCtx)

    expect(folded.messages).toHaveLength(2)
    expect(folded.messages[0]?.attachments).toMatchObject([
      {
        kind: 'image',
        name: 'input.png',
        previewUrl: 'https://hub.example.test/api/nodes/n1/media?sessionId=s-img&attachmentId=att-user-1&mediaType=image%2Fpng&bytes=2048&width=100&height=80&name=input.png&token=tok-img',
      },
    ])
    expect(folded.messages[1]?.toolCalls?.[0]?.attachments).toHaveLength(1)
    expect(folded.messages[1]?.attachments).toHaveLength(2)
    expect(folded.messages[1]?.attachments?.[1]).toMatchObject({
      kind: 'image',
      name: '生成结果图',
      filePath: '/workspace/out/result.webp',
      previewUrl: 'https://hub.example.test/api/nodes/n1/media?sessionId=s-img&path=%2Fworkspace%2Fout%2Fresult.webp&token=tok-img',
    })

    const display = buildBotDisplayMessages(folded.messages)
    expect(display).toHaveLength(2)
    const assistant = display[1]
    expect(assistant?.role).toBe('assistant')
    if (assistant?.role === 'assistant') {
      expect(assistant.attachments).toHaveLength(2)
    }

    const [botViewSrc, sessionViewSrc] = await Promise.all([
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8'),
      readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8'),
    ])
    expect(botViewSrc).toContain('ChatImageGallery')
    expect(botViewSrc).toContain('nativeMarkdownImageCtx')
    expect(botViewSrc).toContain('joinedMarkdownImageCtx')
    expect(sessionViewSrc).toContain('ChatImageGallery')
    expect(sessionViewSrc).toContain('sessionMarkdownImageCtx')
  })

  it('splits ended turns in buildBotDisplayMessages and finalizes prior turns across replay and live transitions', async () => {
    const splitDisplay = buildBotDisplayMessages([
      {
        id: 'u1',
        seq: 1,
        role: 'user',
        time: 1000,
        text: 'round 1',
      },
      {
        id: 'a1',
        seq: 2,
        role: 'assistant',
        time: 1001,
        text: '',
        reasoning: 'step 1',
        isStreaming: false,
      },
      {
        id: 'a2',
        seq: 3,
        role: 'assistant',
        time: 1002,
        text: 'round 1 done',
        reasoning: 'step 2',
        isStreaming: false,
        turnEnded: true,
      },
      {
        id: 'a3',
        seq: 4,
        role: 'assistant',
        time: 2000,
        text: '',
        reasoning: 'round 2 thinking',
        isStreaming: true,
      },
    ])
    expect(splitDisplay).toHaveLength(3)
    expect(splitDisplay[1]).toMatchObject({
      id: 'a1',
      reasoning: 'step 1\n\nstep 2',
      textParts: ['round 1 done'],
      turnEnded: true,
      isStreaming: false,
      isThoughtStreaming: false,
    })
    expect(splitDisplay[2]).toMatchObject({
      id: 'a3',
      reasoning: 'round 2 thinking',
      turnEnded: false,
      isStreaming: true,
      isThoughtStreaming: true,
    })

    const replayedIdle = foldRawEventsToTimeline([
      { event: { seq: 1, time: 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } } },
      { event: { seq: 2, time: 1010, type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'r1' } } } },
      { event: { seq: 3, time: 1020, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{}' } } },
      { event: { seq: 4, time: 1030, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] } } },
      { event: { seq: 5, time: 1040, type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'r2' } } } },
    ], false)
    expect(replayedIdle.messages).toHaveLength(4)
    expect(replayedIdle.messages[1]).toMatchObject({
      isStreaming: false,
      turnEnded: true,
      toolCalls: [{ callId: 'c1', status: 'unconfirmed' }],
    })
    expect(replayedIdle.messages[3]).toMatchObject({
      isStreaming: false,
      turnEnded: true,
    })

    const replayedTurnBoundary = foldRawEventsToTimeline([
      { event: { seq: 1, time: 1000, type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'old' } } } },
      { event: { seq: 2, time: 2000, type: 'turn/start', data: {} } },
      { event: { seq: 3, time: 2010, type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'new' } } } },
    ], true)
    expect(replayedTurnBoundary.messages).toHaveLength(2)
    expect(replayedTurnBoundary.messages[0]).toMatchObject({
      reasoning: 'old',
      isStreaming: false,
      turnEnded: true,
    })
    expect(replayedTurnBoundary.messages[1]).toMatchObject({
      reasoning: 'new',
      isStreaming: true,
    })

    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
    let stream!: EventTarget
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor() { super(); stream = this }
      close() {}
    })
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/auth/status') return Response.json({ userAuthEnabled: false })
      if (path === '/api/nodes') {
        return Response.json({ nodes: [{ serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' }] })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{ serverId: 'n1', serverName: 'MacBook', sessionId: 's-turn', updatedAt: 1000, running: false, blank: false }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string }
        if (body.method === 'session.history') return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
        return Response.json({ result: { ok: true, value: {} } })
      }
      throw new Error(`Unexpected request: ${path}`)
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.connectHub()
      await store.openSession('n1', 's-turn')
      const emitMux = (frame: Record<string, unknown>) => {
        stream.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ serverId: 'n1', channel: 'mux', frame }),
        }))
      }
      const emitHost = (frame: Record<string, unknown>) => {
        stream.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ serverId: 'n1', channel: 'host', frame }),
        }))
      }

      emitMux({ type: 'session/event', sessionId: 's-turn', event: { seq: 1, time: 1000, type: 'turn/start', data: {} } })
      emitMux({ type: 'session/event', sessionId: 's-turn', event: { seq: 2, time: 1010, type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'round1' } } } })
      emitMux({ type: 'session/event', sessionId: 's-turn', event: { seq: 3, time: 1020, type: 'tool/call', data: { callId: 'tc-1', name: 'bash', arguments: '{}' } } })
      emitHost({ type: 'host/session-status', sessionId: 's-turn', running: false })
      expect(store.activeSession?.messages[0]).toMatchObject({
        isStreaming: false,
        turnEnded: true,
        toolCalls: [{ callId: 'tc-1', status: 'unconfirmed' }],
      })

      await store.sendPrompt('start round 2')
      emitMux({ type: 'session/event', sessionId: 's-turn', event: { seq: 4, time: 2000, type: 'turn/start', data: {} } })
      emitMux({ type: 'session/event', sessionId: 's-turn', event: { seq: 5, time: 2010, type: 'assistant/chunk', data: { chunk: { type: 'reasoning-delta', text: 'round2' } } } })

      expect(store.activeSession?.messages).toHaveLength(3)
      expect(store.activeSession?.messages[0]).toMatchObject({
        reasoning: 'round1',
        isStreaming: false,
        turnEnded: true,
        toolCalls: [{ callId: 'tc-1', status: 'unconfirmed' }],
      })
      expect(store.activeSession?.messages[1]?.role).toBe('user')
      expect(store.activeSession?.messages[2]).toMatchObject({
        role: 'assistant',
        reasoning: 'round2',
        isStreaming: true,
      })

      const botView = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
      expect(botView).toContain('activeJoinedTailId')
      expect(botView).toContain('data-joined-pending-thought')
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })
})

describe('DSH queue steer optimistic UI', () => {
  it('shows the steered item as a user bubble immediately, hides interim steering queue state, and marks only failures with steerError', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
    let socket: (EventTarget & { close: () => void }) | undefined
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor() { super(); socket = this }
      close() {}
    })

    const rpcBodies: Array<{ method?: string; payload?: Record<string, unknown> }> = []
    let steerFails = false
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, 'https://ui.example.test').pathname
      if (path === '/api/auth/status') return Response.json({ userAuthEnabled: false })
      if (path === '/api/mais-bot/native-web') return new Response(null, { status: 404 })
      if (path === '/api/nodes') {
        return Response.json({
          nodes: [{ serverId: 'n1', displayName: 'MacBook', transport: 'reverse', status: 'online' }],
        })
      }
      if (path === '/api/sessions') {
        return Response.json({
          items: [{ serverId: 'n1', serverName: 'MacBook', sessionId: 's-steer', updatedAt: 5000, running: true, blank: false }],
          errors: [],
        })
      }
      if (path === '/api/nodes/n1/rpc') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; payload?: Record<string, unknown> }
        rpcBodies.push(body)
        if (body.method === 'session.history') {
          return Response.json({ result: { ok: true, value: { hasMore: false, events: [] } } })
        }
        if (body.method === 'session.models') {
          return Response.json({ result: { ok: true, value: { current: { provider: 'p', model: 'm' }, routable: true, groups: [] } } })
        }
        if (body.method === 'agentPreset.list') {
          return Response.json({ result: { ok: true, value: { presets: [] } } })
        }
        if (body.method === 'session.updateQueue') {
          if (steerFails) {
            return Response.json({ result: { ok: false, error: { code: 'session/steer-unavailable', message: '当前回合已结束，无法引导' } } })
          }
          return Response.json({ result: { ok: true, value: { ok: true } } })
        }
        return Response.json({ result: { ok: true, value: {} } })
      }
      return Response.json({})
    }))

    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await store.connectHub()
      await store.openSession('n1', 's-steer')
      const sendWs = (frame: Record<string, unknown>) => {
        socket?.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ serverId: 'n1', channel: 'mux', rpcId: 'rpc-1', frame }),
        }))
      }
      sendWs({
        type: 'session/queue',
        sessionId: 's-steer',
        items: [{ id: 'q-1', placement: 'queued', message: { content: [{ type: 'text', text: '优先处理这条' }] } }],
      })
      expect(store.activeSession?.queue.map(q => q.id)).toEqual(['q-1'])

      const firstSteer = store.updateQueueItem('q-1', { kind: 'steer' })
      expect(store.activeSession?.queue).toEqual([])
      expect(store.activeSession?.messages.at(-1)).toMatchObject({
        id: 'optimistic-user-steer-q-1',
        role: 'user',
        text: '优先处理这条',
      })
      expect(store.activeSession?.messages.at(-1)?.steerError).toBeUndefined()
      await firstSteer

      sendWs({
        type: 'session/projection',
        sessionId: 's-steer',
        key: 'inbox',
        value: { 'next-turn': [], 'next-step': [{ id: 'q-1', content: [{ type: 'text', text: '优先处理这条' }], source: { kind: 'user' } }] },
      })
      expect(store.activeSession?.queue).toEqual([])

      sendWs({
        type: 'session/event',
        sessionId: 's-steer',
        event: {
          seq: 1,
          time: 1010,
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '优先处理这条' }] },
        },
      })
      sendWs({ type: 'session/queue', sessionId: 's-steer', items: [] })
      const userMessages = store.activeSession?.messages.filter(m => m.role === 'user' && m.text === '优先处理这条') ?? []
      expect(userMessages).toHaveLength(1)
      expect(userMessages[0]?.id).not.toBe('optimistic-user-steer-q-1')
      expect(store.activeSession?.queue).toEqual([])

      sendWs({
        type: 'session/queue',
        sessionId: 's-steer',
        items: [{ id: 'q-2', placement: 'queued', message: { content: [{ type: 'text', text: '这条会失败' }] } }],
      })
      steerFails = true
      await expect(store.updateQueueItem('q-2', { kind: 'steer' })).resolves.toBeUndefined()
      expect(store.activeSession?.queue.map(q => q.id)).toEqual(['q-2'])
      expect(store.activeSession?.messages.find(m => m.id === 'optimistic-user-steer-q-2')).toMatchObject({
        role: 'user',
        text: '这条会失败',
        steerError: '当前回合已结束，无法引导',
      })
      expect(rpcBodies.filter(b => b.method === 'session.updateQueue')).toHaveLength(2)
    } finally {
      disposePinia(pinia)
      vi.unstubAllGlobals()
    }
  })
})

it('uses auto-fill for the recent Bot card grid so a single card keeps the standard column width', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/AgentCardsCanvas.vue'), 'utf8')
  const start = source.indexOf('aria-label="最近进入对话的 Bot"')
  const gridStart = source.indexOf('ref="recentGridEl"', start)
  expect(start).toBeGreaterThan(-1)
  expect(gridStart).toBeGreaterThan(start)
  const tag = source.slice(gridStart, source.indexOf('>', gridStart))
  expect(tag).toContain('md:grid-cols-[repeat(auto-fill,minmax(min(100%,15.5rem),1fr))]')
  expect(tag).not.toContain('auto-fit')
})

it('sizing and wrapping rules on user bubbles avoid forcing short lines into extra wraps', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
  const wrapBlock = source.slice(source.indexOf('.bt-ubwrap {'), source.indexOf('.bt-steer-error {'))
  const bodyBlock = source.slice(source.indexOf('.bt-ubody {'), source.indexOf('.dsb-mention-tags {'))
  expect(wrapBlock).toContain('max-width: min(525px, 82%)')
  expect(wrapBlock).toContain('min-width: 0')
  expect(bodyBlock).toContain('max-width: 100%')
  expect(bodyBlock).toContain('overflow-wrap: break-word')
  expect(bodyBlock).toContain('word-break: normal')
  expect(bodyBlock).not.toContain('word-break: break-word')
})
