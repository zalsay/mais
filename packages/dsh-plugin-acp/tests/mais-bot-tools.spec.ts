import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, type BotToolsConfig } from '../src/bot-tools.js'

const token = `mais_share_${'a'.repeat(64)}`
const config = { hubUrl: 'https://mais.example/dsh-hub/', tokenEnv: 'MAIS_TEST_BOT_TOKEN' }
const exec = { signal: new AbortController().signal } as ToolRunContext

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

function mount(overrides: Partial<BotToolsConfig> = {}, credential = token) {
  vi.stubEnv('MAIS_TEST_BOT_TOKEN', credential)
  const tools = new Map<string, ToolDefinition>()
  const context = { tools: { register(tool: ToolDefinition) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } } } as unknown as Context
  apply(context, { ...config, ...overrides })
  const execute = async (tool: string, args: unknown) => tools.get(tool)!.execute(args, exec)
  return { tools, execute }
}

it('registers exactly three native tools and uses scoped HTTPS paths without redirects', async () => {
  const { tools, execute } = mount()
  expect([...tools.keys()]).toEqual(['mais_list_shared_sessions', 'mais_read_session', 'mais_send_message'])
  const fetchMock = vi.fn(async (_url: string, options: RequestInit) => Response.json({ accepted: true }, { status: options.method === 'POST' ? 202 : 200 }))
  vi.stubGlobal('fetch', fetchMock)
  await execute('mais_list_shared_sessions', {})
  await execute('mais_read_session', { shareId: 'task', limit: 7 })
  await execute('mais_send_message', { shareId: 'task', text: 'next step', requestId: 'task-1' })
  await execute('mais_read_session', { shareId: 'task', requestId: 'task-1' })
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://mais.example/dsh-hub/api/bot-sessions',
    'https://mais.example/dsh-hub/api/bot-sessions/task?limit=7',
    'https://mais.example/dsh-hub/api/bot-sessions/task/messages',
    'https://mais.example/dsh-hub/api/bot-sessions/task/messages/task-1',
  ])
  for (const [, options] of fetchMock.mock.calls) {
    expect(options.redirect).toBe('error')
    expect(new Headers(options.headers).get('authorization')).toBe(`Bearer ${token}`)
  }
  expect(JSON.parse(String(fetchMock.mock.calls[2]![1].body))).toEqual({ text: 'next step', requestId: 'task-1' })
})

it('rejects crafted params and does not retry an unconfirmed send', async () => {
  const { execute } = mount()
  const fetchMock = vi.fn(async () => { throw new Error('test transport failure') })
  vi.stubGlobal('fetch', fetchMock)
  await expect(execute('mais_read_session', { shareId: '../api/nodes' })).rejects.toThrow()
  await expect(execute('mais_read_session', { shareId: 'task', beforeSeq: -1 })).rejects.toThrow()
  await expect(execute('mais_read_session', { shareId: 'task', beforeSeq: 4, requestId: 'receipt' })).rejects.toThrow()
  await expect(execute('mais_send_message', { shareId: 'task', text: '/abort' })).rejects.toThrow()
  await expect(execute('mais_send_message', { shareId: 'task', text: 'hi', mode: 'steer' })).rejects.toThrow()
  expect(fetchMock).not.toHaveBeenCalled()
  await expect(execute('mais_send_message', { shareId: 'task', text: 'next step' })).rejects.toThrow(/不要自动重试/)
  expect(fetchMock).toHaveBeenCalledTimes(1)
})


it('registers joined session, Bot creation and Todo tools with account-scoped HTTP', async () => {
  const credential = 'account-tools-fixture-'.repeat(3)
  const { tools, execute } = mount({ mode: 'joined' }, credential)
  expect([...tools.keys()]).toEqual([
    'mais_list_tasks', 'mais_create_task', 'mais_update_task', 'mais_notify_acp_plugin_update',
    'mais_list_recent_bots', 'mais_group_call', 'mais_list_all_sessions',
    'mais_list_bots', 'create_bot', 'mais_read_session', 'mais_send_message',
  ])
  expect(tools.get('mais_send_message')?.parameters).toMatchObject({ required: ['shareId', 'text'], additionalProperties: false })
  const offline = { error: 'node_offline', message: '远程节点离线。' }
  const assistant = { serverId: 'worker', name: 'Editor', role: 'Editing', instructions: 'Review releases for clarity.' }
  const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    if (options.method !== 'POST') return Response.json({})
    if (url.endsWith('/bots')) return Response.json({ shareId: 'created' }, { status: 201 })
    return Response.json(offline, { status: 503 })
  })
  vi.stubGlobal('fetch', fetchMock)
  await execute('mais_list_bots', {})
  await expect(execute('create_bot', assistant)).resolves.toMatchObject({ shareId: 'created' })
  await execute('mais_read_session', { shareId: 'original' })
  await expect(execute('mais_send_message', { shareId: 'original', text: 'status?', requestId: 'one' })).resolves.toEqual(offline)
  await execute('mais_read_session', { shareId: 'original', requestId: 'one' })
  await execute('mais_list_tasks', {})
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://mais.example/dsh-hub/api/native-tools/bots',
    'https://mais.example/dsh-hub/api/native-tools/bots',
    'https://mais.example/dsh-hub/api/native-tools/bots/original?limit=15',
    'https://mais.example/dsh-hub/api/native-tools/bots/original/messages',
    'https://mais.example/dsh-hub/api/native-tools/bots/original/messages/one',
    'https://mais.example/dsh-hub/api/native-tools/tasks',
  ])
  for (const [, options] of fetchMock.mock.calls) {
    expect(new Headers(options.headers).get('authorization')).toBe(`Bearer ${credential}`)
  }
  expect(JSON.parse(String(fetchMock.mock.calls[1]![1].body))).toEqual(assistant)
})

it('binds mais_group_call to DSH agent session identity and concludes turn only on Hub acceptance', async () => {
  const credential = 'account-tools-fixture-'.repeat(3)
  const { tools } = mount({ mode: 'joined' }, credential)
  const tool = tools.get('mais_group_call')!
  const concludeTurn = vi.fn()
  const ctx = { signal: new AbortController().signal, agent: { id: 'session-host-1' }, concludeTurn } as unknown as ToolRunContext

  const acceptedFetch = vi.fn(async () => Response.json({ ok: true, acceptedCount: 1, callIds: ['call-1'] }))
  vi.stubGlobal('fetch', acceptedFetch)
  const ok = await tool.execute({ note: '分工', calls: [{ memberId: 'm1', question: '能发布吗？' }] }, ctx)
  expect(ok).toMatchObject({ ok: true, acceptedCount: 1 })
  expect(concludeTurn).toHaveBeenCalledTimes(1)
  expect(acceptedFetch.mock.calls[0]![0]).toBe('https://mais.example/dsh-hub/api/native-tools/group-call')
  expect(new Headers(acceptedFetch.mock.calls[0]![1]!.headers).get('x-mais-agent-session')).toBe('session-host-1')
  expect(JSON.parse(String(acceptedFetch.mock.calls[0]![1]!.body))).toEqual({ note: '分工', calls: [{ memberId: 'm1', question: '能发布吗？' }] })

  concludeTurn.mockClear()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'member_out_of_user_scope', message: '超出用户限定范围' }, { status: 400 })))
  const rejected = await tool.execute({ calls: [{ memberId: 'other', question: '越权' }] }, ctx)
  expect(rejected).toMatchObject({ error: 'member_out_of_user_scope' })
  expect(concludeTurn).not.toHaveBeenCalled()

  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
  await expect(tool.execute({ calls: [{ memberId: 'm1', question: '再问' }] }, ctx)).rejects.toThrow(/核对是否已生成点名卡/)
  expect(concludeTurn).not.toHaveBeenCalled()

  await expect(tool.execute({ calls: [{ memberId: 'm1', question: 'hi' }] }, exec)).rejects.toThrow(/会话身份/)
  expect(concludeTurn).not.toHaveBeenCalled()
})

it('invokes ACP plugin update notifications through native-tools auth and surfaces server errors', async () => {
  const credential = 'account-tools-fixture-'.repeat(3)
  const { tools, execute } = mount({ mode: 'joined' }, credential)
  expect(tools.get('mais_notify_acp_plugin_update')?.parameters).toEqual({
    type: 'object', properties: {}, required: [], additionalProperties: false,
  })
  const result = { targetVersion: '0.0.10', notified: [], failed: [], upToDate: 2 }
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json({ error: 'admin_required', message: '仅管理员可以通知 ACP 插件更新。' }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ message: 'no code' }, { status: 500 }))
  vi.stubGlobal('fetch', fetchMock)
  await expect(execute('mais_notify_acp_plugin_update', {})).resolves.toEqual(result)
  await expect(execute('mais_notify_acp_plugin_update', {})).resolves.toMatchObject({ error: 'admin_required' })
  await expect(execute('mais_notify_acp_plugin_update', {})).rejects.toThrow(/不要自动重试/)
  await expect(execute('mais_notify_acp_plugin_update', { all: true })).rejects.toThrow('无效的 Mais 工具参数。')
  expect(fetchMock).toHaveBeenCalledTimes(3)
  for (const [url, options] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
    expect(url).toBe('https://mais.example/dsh-hub/api/native-tools/acp-plugin-update-notifications')
    expect(options.method).toBe('POST')
    expect(options.redirect).toBe('error')
    expect(options.body).toBeUndefined()
    expect(new Headers(options.headers).get('authorization')).toBe(`Bearer ${credential}`)
  }
})

it('lists recent Bots and all node sessions via joined native-tools GET endpoints', async () => {
  const credential = 'account-tools-fixture-'.repeat(3)
  const { tools, execute } = mount({ mode: 'joined' }, credential)
  expect(tools.get('mais_list_recent_bots')?.description?.slice(0, 40)).toContain('最近Bot')
  expect(tools.get('mais_list_all_sessions')?.description?.slice(0, 40)).toContain('所有节点')
  const recentPayload = { items: [{ serverId: 'n1', sessionId: 's1', openedAt: 5, online: true, joined: false }] }
  const sessionsPayload = { total: 1, returned: 1, sessions: [{ serverId: 'n1', sessionId: 's1' }], errors: [], offlineServers: [] }
  const fetchMock2 = vi.fn()
    .mockResolvedValueOnce(Response.json(recentPayload))
    .mockResolvedValueOnce(Response.json(recentPayload))
    .mockResolvedValueOnce(Response.json(sessionsPayload))
    .mockResolvedValueOnce(Response.json({ error: 'node_not_found', message: '指定节点不存在。' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ message: 'bad' }, { status: 500 }))
  vi.stubGlobal('fetch', fetchMock2)
  await expect(execute('mais_list_recent_bots', {})).resolves.toEqual(recentPayload)
  await expect(execute('mais_list_recent_bots', { limit: 12 })).resolves.toEqual(recentPayload)
  await expect(execute('mais_list_all_sessions', { serverId: 'node b', limit: 30, includeSubagents: true })).resolves.toEqual(sessionsPayload)
  await expect(execute('mais_list_all_sessions', { serverId: 'missing' })).resolves.toMatchObject({ error: 'node_not_found' })
  await expect(execute('mais_list_all_sessions', {})).rejects.toThrow('读取所有节点会话列表失败')

  expect(fetchMock2.mock.calls.map(([url]) => url)).toEqual([
    'https://mais.example/dsh-hub/api/native-tools/recent-bots',
    'https://mais.example/dsh-hub/api/native-tools/recent-bots?limit=12',
    'https://mais.example/dsh-hub/api/native-tools/all-sessions?serverId=node+b&limit=30&includeSubagents=true',
    'https://mais.example/dsh-hub/api/native-tools/all-sessions?serverId=missing',
    'https://mais.example/dsh-hub/api/native-tools/all-sessions',
  ])
  for (const [, options] of fetchMock2.mock.calls as Array<[string, RequestInit]>) {
    expect(options.method).toBe('GET')
    expect(options.redirect).toBe('error')
    expect(new Headers(options.headers).get('authorization')).toBe(`Bearer ${credential}`)
  }

  await expect(execute('mais_list_recent_bots', { limit: 0 })).rejects.toThrow('limit')
  await expect(execute('mais_list_recent_bots', { limit: 51 })).rejects.toThrow('limit')
  await expect(execute('mais_list_all_sessions', { limit: 201 })).rejects.toThrow('limit')
  await expect(execute('mais_list_all_sessions', { includeSubagents: 'true' })).rejects.toThrow('includeSubagents')
  await expect(execute('mais_list_all_sessions', { serverId: '' })).rejects.toThrow('serverId')
  expect(fetchMock2).toHaveBeenCalledTimes(5)
})
