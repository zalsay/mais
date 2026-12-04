import { readFile } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { HubClient } from '../src/api/hubClient.js'

afterEach(() => vi.unstubAllGlobals())

it('sends only the existing session identity for join and removal', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ botId: 'mais-bot' }))
  vi.stubGlobal('fetch', fetch)
  const client = new HubClient({ baseUrl: 'https://hub.example', token: 'personal-session' })
  const target = { serverId: 'node-a', sessionId: 'existing' }
  const signal = new AbortController().signal
  await client.setMaisBotSessionMembership(target, true, signal)
  await client.setMaisBotSessionMembership(target, false, signal)
  expect(fetch.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(String(init.body)), init.headers])).toEqual([
    ['https://hub.example/api/mais-bot/session-access', 'POST', target, expect.objectContaining({ authorization: 'Bearer personal-session' })],
    ['https://hub.example/api/mais-bot/session-access/revoke', 'POST', target, expect.objectContaining({ authorization: 'Bearer personal-session' })],
  ])
})

it('uses the card menu directly without a permission dialog or a second send enablement', async () => {
  const read = (component: string) => readFile(new URL(`../src/components/${component}.vue`, import.meta.url), 'utf8')
  const [cards, left, workspace] = await Promise.all(['AgentCardsCanvas', 'LeftCoordinatorPanel', 'BotWorkspaceView'].map(read))
  expect(cards).toContain('@click="toggleBotMembership(session)"')
  expect(cards).toContain('@click="toggleBotMembership(item)"')
  expect(cards).not.toContain('MaisBotSessionAccessDialog')
  expect(left).not.toContain('开启发送权限')
  expect(workspace).not.toContain('开启发送消息权限')
})
