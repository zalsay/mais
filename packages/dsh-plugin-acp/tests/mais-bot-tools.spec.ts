import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply } from '../src/bot-tools.js'

const token = `mais_share_${'a'.repeat(64)}`
const config = { hubUrl: 'https://mais.example/dsh-hub/', tokenEnv: 'MAIS_TEST_BOT_TOKEN' }
const exec = { signal: new AbortController().signal } as ToolRunContext

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

function mount() {
  vi.stubEnv('MAIS_TEST_BOT_TOKEN', token)
  const tools = new Map<string, ToolDefinition>()
  const context = { tools: { register(tool: ToolDefinition) {
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } } } as unknown as Context
  apply(context, config)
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
  await expect(execute('mais_send_message', { shareId: 'task', text: '/abort' })).rejects.toThrow()
  await expect(execute('mais_send_message', { shareId: 'task', text: 'hi', mode: 'steer' })).rejects.toThrow()
  expect(fetchMock).not.toHaveBeenCalled()
  await expect(execute('mais_send_message', { shareId: 'task', text: 'next step' })).rejects.toThrow(/不要自动重试/)
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
