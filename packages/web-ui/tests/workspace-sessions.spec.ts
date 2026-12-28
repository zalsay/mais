import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const parent = {
  serverId: 'node', serverName: 'DSH', sessionId: 'parent', title: '项目',
  updatedAt: 1, running: false, blank: false,
}
const child = { ...parent, sessionId: 'child', origin: 'subagent', updatedAt: 2, running: true }
const childWithParent = { ...parent, sessionId: 'child-with-parent', parentSessionId: 'parent', title: '内部任务' }
const acp = { ...parent, serverId: 'acp-node', serverName: 'ACP', sessionId: 'acp', title: 'ACP 会话' }

let pinia: ReturnType<typeof createPinia>
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  pinia = createPinia()
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/nodes') return Response.json({ nodes: ['node', 'acp-node'].map(serverId => ({ serverId, displayName: serverId, status: 'online', transport: 'reverse' })) })
    if (url === '/api/sessions?serverId=node') return Response.json({ items: [parent, child, childWithParent], errors: [] })
    if (url === '/api/sessions?serverId=acp-node') return Response.json({ items: [acp], errors: [] })
    if (url === '/api/nodes/node/rpc') {
      const { method, payload } = JSON.parse(String(init?.body))
      if (method === 'session.history' && payload.sessionId !== 'parent') {
        return Response.json({ result: { ok: false, error: { message: 'subagent Sessions require their durable parent address' } } })
      }
      const value = method === 'session.history' ? { events: [], hasMore: false } : undefined
      return Response.json({ result: { ok: true, value } })
    }
    throw new Error(`Unexpected request: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
})

it('excludes subagents before grouping, searching and counting workspace sessions', async () => {
  const store = useHubStore(pinia)
  await store.refreshNodes()
  await store.loadServerSessions('node')
  await store.loadServerSessions('acp-node')

  expect(store.filteredSessionGroups.map(group => group.sessions.map(session => session.sessionId)))
    .toEqual([['parent'], ['acp']])
  expect(store.workspaceSessions.map(session => session.sessionId)).toEqual(['parent', 'acp'])
  expect(store.statusCounts).toMatchObject({ all: 2, running: 0 })
  expect(store.titleGroupStatusCounts).toMatchObject({ all: 2, running: 0 })
  expect(store.sessions.map(session => session.sessionId)).toEqual(['child', 'parent', 'child-with-parent', 'acp'])

  store.searchQuery = '内部任务'
  expect(store.filteredSessionGroups).toEqual([])
})

it('does not open known subagents or fetch their history from a direct entry', async () => {
  const store = useHubStore(pinia)
  await store.refreshNodes()
  await store.loadServerSessions('node')
  await store.openSession('node', 'parent')
  expect(store.activeSession).toMatchObject({ sessionId: 'parent', historyLoaded: true })
  expect(fetchMock).toHaveBeenCalledWith('/api/nodes/node/rpc', expect.objectContaining({
    body: JSON.stringify({ method: 'session.history', payload: { sessionId: 'parent', maxMessages: 50 } }),
  }))
  fetchMock.mockClear()

  await store.openSession('node', 'child')
  await store.openSession('node', 'child-with-parent')

  expect(fetchMock).not.toHaveBeenCalled()
  expect(store.activeSession?.sessionId).toBe('parent')
})

it('merges running execution status into the header capsule pill with loading animation', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8')
  const headerStart = source.indexOf('<!-- Desktop Session context and actions -->')
  const scrollIdx = source.indexOf('ref="scrollContainerEl"')
  expect(headerStart).toBeGreaterThan(-1)
  expect(scrollIdx).toBeGreaterThan(headerStart)
  const headerSection = source.slice(headerStart, scrollIdx)
  expect(headerSection).toContain('<Teleport defer to="#top-header-bot-slot">')
  expect(headerSection).toContain(':style="sessionThemeStyle"')
  expect(headerSection).not.toContain('<header')
  expect(headerSection).toContain('thinking-glass')
  expect(headerSection).toContain('session-running-dots')
  expect(headerSection).toContain('session-running-dot')
  expect(headerSection).not.toContain('progress_activity')
  expect(source).toContain('sessionRunningDotPulse')
  expect(headerSection).toContain('runningDetail')
  expect(source).toContain("text.startsWith('工作目录：')")
  expect(headerSection).not.toContain('实时执行状态')
  expect(headerSection).not.toContain('中断轮次')
})

it('places Join Mais Bot before Fork in SessionChatView and groups #session-switcher by server with expand/collapse', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8')
  const joinIdx = source.indexOf('加入到 Mais Bot')
  const forkIdx = source.indexOf('aria-label="创建分支会话"')
  expect(joinIdx).toBeGreaterThan(-1)
  expect(forkIdx).toBeGreaterThan(joinIdx)

  const switcherStart = source.indexOf('id="session-switcher"')
  expect(switcherStart).toBeGreaterThan(-1)
  const switcherSection = source.slice(switcherStart)
  expect(switcherSection).toContain('switcherServerGroups')
  expect(switcherSection).toContain('isSwitcherServerExpanded')
  expect(switcherSection).toContain('toggleAllSwitcherServers')
})

it('provides copy and inline edit/resend actions on user messages and copy on agent replies in SessionChatView', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8')
  expect(source).toContain('copyMessageText')
  expect(source).toContain('startEditUserMessage')
  expect(source).toContain('submitEditUserMessage')
  expect(source).toContain("aria-label=\"编辑重发\"")
  expect(source).toContain('aria-label="编辑并重发消息"')
  expect(source).toContain("'复制消息'")
  expect(source).toContain("'复制回复'")
  expect(source).toContain('!m.isStreaming')
})

it('shows workspace user messages immediately on send, replaces on downlink echo, and rolls back on failure', async () => {
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173', pathname: '/' })
  let stream!: EventTarget
  vi.stubGlobal('WebSocket', class extends EventTarget {
    constructor() { super(); stream = this }
    close() {}
  })
  let promptAttempt = 0
  let resolvePromptOk!: (res: Response) => void
  const promptOkPromise = new Promise<Response>((resolve) => { resolvePromptOk = resolve })
  let resolvePromptFail!: (res: Response) => void
  const promptFailPromise = new Promise<Response>((resolve) => { resolvePromptFail = resolve })

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/status') return Response.json({ userAuthEnabled: false })
    if (url === '/api/nodes') return Response.json({ nodes: [{ serverId: 'node', displayName: 'DSH', status: 'online', transport: 'reverse' }] })
    if (url === '/api/sessions?serverId=node') return Response.json({ items: [parent], errors: [] })
    if (url === '/api/nodes/node/rpc') {
      const { method } = JSON.parse(String(init?.body))
      if (method === 'session.history') return Response.json({ result: { ok: true, value: { events: [], hasMore: false } } })
      if (method === 'session.prompt') {
        promptAttempt += 1
        return promptAttempt === 1 ? promptOkPromise : promptFailPromise
      }
    }
    throw new Error(`Unexpected request: ${url}`)
  }))

  const store = useHubStore(pinia)
  await store.connectHub()
  await store.openSession('node', 'parent')

  const sendOk = store.sendPrompt('工作台立即上屏')
  expect(store.activeSession?.messages).toHaveLength(1)
  expect(store.activeSession?.messages[0]).toMatchObject({ role: 'user', text: '工作台立即上屏' })
  expect(store.activeSession?.messages[0]?.id.startsWith('optimistic-user-')).toBe(true)

  stream.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      serverId: 'node',
      channel: 'mux',
      frame: {
        type: 'session/event',
        sessionId: 'parent',
        event: {
          seq: 1,
          time: 100,
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '工作台立即上屏' }] },
        },
      },
    }),
  }))

  expect(store.activeSession?.messages).toHaveLength(1)
  expect(store.activeSession?.messages[0]).toMatchObject({ role: 'user', seq: 1, text: '工作台立即上屏' })
  expect(store.activeSession?.messages[0]?.id.startsWith('optimistic-user-')).toBe(false)

  resolvePromptOk(Response.json({ result: { ok: true, value: null } }))
  await sendOk

  const sendFail = store.sendPrompt('工作台失败回滚')
  expect(store.activeSession?.messages.map(m => [m.role, m.text])).toEqual([
    ['user', '工作台立即上屏'],
    ['user', '工作台失败回滚'],
  ])

  resolvePromptFail(Response.json({ result: { ok: false, error: { message: 'RPC failed' } } }))
  await expect(sendFail).rejects.toThrow('RPC failed')
  expect(store.activeSession?.messages.map(m => [m.role, m.text])).toEqual([
    ['user', '工作台立即上屏'],
    ['system-notice', '发送失败：RPC failed'],
  ])
})

it('renders queue actions as icon buttons and uses an auto-sized full-width edit textarea in SessionChatView', async () => {
  const source = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/SessionChatView.vue'), 'utf8')
  const start = source.indexOf('<!-- QueueDock -->')
  const end = source.indexOf('<DshComposer', start)
  expect(start).toBeGreaterThan(-1)
  const queue = source.slice(start, end)

  expect(queue).toContain('aria-label="编辑排队消息"')
  expect(queue).toContain('aria-label="插话发送排队消息"')
  expect(queue).toContain('aria-label="删除排队消息"')
  expect(queue).not.toContain('>Steer<')
  expect(queue).toContain('<textarea')
  expect(queue).toContain('@input="resizeQueueEditor"')
  expect(queue).toContain('@keydown.enter.exact.prevent="saveEditQueue(item.id)"')
  expect(queue).toContain('@keydown.esc.prevent="cancelEditQueue"')
  expect(queue).toContain('aria-label="保存排队消息"')
  expect(queue).toContain('aria-label="取消编辑排队消息"')
})

it('renders an exclamation marker in front of user bubbles only when steerError is present', async () => {
  const cases: Array<{ file: string; marker: string; bubble: string }> = [
    { file: 'SessionChatView.vue', marker: 'v-if="m.steerError"', bubble: 'bg-studio-accent text-studio-on-accent' },
    { file: 'BotWorkspaceView.vue', marker: 'v-if="m.steerError"', bubble: '<div class="bt-ubody">' },
    { file: 'LeftCoordinatorPanel.vue', marker: 'v-if="msg.steerError"', bubble: 'coord-user-bubble w-full rounded-xl' },
  ]
  for (const item of cases) {
    const source = await readFile(resolve(process.cwd(), `packages/web-ui/src/components/${item.file}`), 'utf8')
    expect(source).toContain(item.marker)
    expect(source.indexOf(item.marker)).toBeLessThan(source.indexOf(item.bubble))
    expect(source).toContain('text-rose-')
  }
})
