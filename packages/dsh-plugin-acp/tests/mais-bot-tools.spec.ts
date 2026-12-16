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
    'mais_list_tasks', 'mais_create_task', 'mais_update_task',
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
