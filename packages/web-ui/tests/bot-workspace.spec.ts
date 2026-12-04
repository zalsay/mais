import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HubNodeInfo } from '@dsh-hub/protocol'
import type { MaisBotJoinedSession } from '../src/api/hubClient.js'
import type { HubSessionView } from '../src/types.js'
import { buildJoinedBotsList, formatCoordinatorThinkingLabel } from '../src/utils/botWorkspace.js'
import { effectiveBotColor } from '../src/utils/botCatalog.js'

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
    expect(botView).toContain('botStatusDotStyle')
    expect(botView).toContain('dsb-thought-label')
    expect(botView).toContain('is-shimmer')
    expect(botView).not.toContain('正在回复…')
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
})
