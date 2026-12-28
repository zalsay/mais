import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HubNodeInfo, HubSessionSummary } from '@dsh-hub/protocol'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { buildHubApp } from '../src/app.js'
import { resolveHubConfig } from '../src/config.js'
import type { NodeRegistry } from '../src/node-registry.js'
import { UserStore } from '../src/user-store.js'
import { apply as mountBotTools, Config as botToolsConfig } from '../../dsh-plugin-acp/src/bot-tools.js'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('native tools recent-bots and all-sessions listing', () => {
  it('scopes recent bots to the tools account and lists node sessions with joined shareIds', async () => {
    const dir = mkdtempSync(join('/tmp', 'hub-native-list-tools-'))
    tempDirs.push(dir)
    const webDistDir = join(dir, 'web')
    mkdirSync(join(webDistDir, 'plugins'), { recursive: true })
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html>')

    const adminToken = 'native-list-admin-token-0123456789abcdef0'
    const memberToken = 'native-list-member-token-0123456789abcdef'
    vi.stubEnv('LIST_ADMIN_TOKEN', adminToken)
    vi.stubEnv('LIST_MEMBER_TOKEN', memberToken)

    const usersFile = join(dir, 'users.yaml')
    const seedUsers = new UserStore(usersFile)
    const adminUser = seedUsers.createUser({ username: 'admin', password: 'test-password', role: 'admin' })
    const memberUser = seedUsers.createUser({ username: 'member', password: 'test-password', role: 'user' })

    const nodes: HubNodeInfo[] = [
      { serverId: 'node-a', displayName: '节点 A', status: 'online', transport: 'reverse' },
      { serverId: 'node-b', displayName: '节点 B', status: 'online', transport: 'reverse' },
      { serverId: 'node-off', displayName: '离线节点', status: 'offline', transport: 'reverse' },
    ]
    const allItems: HubSessionSummary[] = [
      { serverId: 'node-a', serverName: '节点 A', sessionId: 's-root', updatedAt: 3000, running: true, blank: false, title: '日常编码会话', cwd: '/repo' },
      { serverId: 'node-a', serverName: '节点 A', sessionId: 's-sub', updatedAt: 2500, running: false, blank: false, origin: 'subagent', parentSessionId: 's-root' },
      { serverId: 'node-b', serverName: '节点 B', sessionId: 's-b', updatedAt: 2000, running: false, blank: false, title: '设计评审会话' },
    ]
    const connections = new Map(nodes.filter(n => n.status === 'online').map(n => [n.serverId, { isDshNode: true }]))
    const fakeRegistry = {
      listNodes: () => nodes,
      getConnection: (serverId: string) => connections.get(serverId),
      supportsOfflinePrompts: () => false,
      listAllSessions: async (serverId?: string) => ({
        items: allItems.filter(item => serverId === undefined || item.serverId === serverId),
        errors: [],
      }),
      closeAll: async () => {},
    } as unknown as NodeRegistry

    const config = resolveHubConfig({
      port: 0,
      webDistDir,
      usersFile,
      nativeWeb: {
        accounts: [
          { username: adminUser.username, userCreatedAt: adminUser.createdAt, toolsTokenEnv: 'LIST_ADMIN_TOKEN' },
          { username: memberUser.username, userCreatedAt: memberUser.createdAt, toolsTokenEnv: 'LIST_MEMBER_TOKEN' },
        ],
      },
    })
    const { app } = await buildHubApp(config, fakeRegistry)
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const address = app.server.address() as { port: number }
    const base = `http://127.0.0.1:${address.port}`

    const login = async (username: string) => {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'test-password' }),
      })
      return (await res.json() as { token: string }).token
    }
    const adminWeb = await login('admin')
    const memberWeb = await login('member')
    const putRecent = async (webToken: string, record: Record<string, unknown>) => fetch(`${base}/api/mais-bot/recent-bots`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${webToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(record),
    })
    expect((await putRecent(adminWeb, { serverId: 'node-a', sessionId: 's-root', openedAt: 100, title: '日常编码会话' })).status).toBe(200)
    expect((await putRecent(adminWeb, { serverId: 'node-b', sessionId: 's-unjoined', openedAt: 200, title: '未加入的最近会话' })).status).toBe(200)
    expect((await putRecent(memberWeb, { serverId: 'node-b', sessionId: 's-b', openedAt: 300, title: '成员自己的最近会话' })).status).toBe(200)

    const joinRes = await fetch(`${base}/api/mais-bot/session-access`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminWeb}`, 'content-type': 'application/json' },
      body: JSON.stringify({ serverId: 'node-a', sessionId: 's-root' }),
    })
    expect(joinRes.status, await joinRes.clone().text()).toBe(200)
    const joinedShareId = (await joinRes.json() as { shareId: string }).shareId
    expect(typeof joinedShareId).toBe('string')

    expect((await fetch(`${base}/api/native-tools/recent-bots`)).status).toBe(401)
    expect((await fetch(`${base}/api/native-tools/all-sessions`)).status).toBe(401)

    const mountFor = (tokenEnv: string) => {
      const registered = new Map<string, ToolDefinition>()
      const ctx = { tools: { register(tool: ToolDefinition) { registered.set(tool.name, tool); return () => {} } } } as unknown as Context
      mountBotTools(ctx, botToolsConfig({ hubUrl: base, tokenEnv, mode: 'joined' }))
      const exec = { signal: new AbortController().signal } as never
      return async (name: string, args: object) => registered.get(name)!.execute(args, exec) as Promise<Record<string, unknown>>
    }
    const adminTools = mountFor('LIST_ADMIN_TOKEN')
    const memberTools = mountFor('LIST_MEMBER_TOKEN')

    const adminRecent = await adminTools('mais_list_recent_bots', {}) as { items: Array<Record<string, unknown>> }
    expect(adminRecent.items).toHaveLength(2)
    expect(adminRecent.items.map(item => [item.sessionId, item.joined, item.shareId, item.online])).toEqual([
      ['s-unjoined', false, undefined, true],
      ['s-root', true, joinedShareId, true],
    ])
    expect(adminRecent.items[0]?.lastMessageText).toBeUndefined()

    const memberRecent = await memberTools('mais_list_recent_bots', {}) as { items: Array<Record<string, unknown>> }
    expect(memberRecent.items.map(item => item.sessionId)).toEqual(['s-b'])

    const allDefault = await adminTools('mais_list_all_sessions', {}) as {
      total: number; returned: number; sessions: Array<Record<string, unknown>>
      errors: unknown[]; offlineServers: Array<{ serverId: string }>
    }
    expect(allDefault.total).toBe(2)
    expect(allDefault.returned).toBe(2)
    expect(allDefault.sessions.map(item => item.sessionId).sort()).toEqual(['s-b', 's-root'])
    expect(allDefault.sessions.find(item => item.sessionId === 's-root')?.shareId).toBe(joinedShareId)
    expect(allDefault.sessions.find(item => item.sessionId === 's-b')?.joined).toBe(false)
    expect(allDefault.offlineServers).toEqual([{ serverId: 'node-off', name: '离线节点', status: 'offline' }])

    const withSub = await adminTools('mais_list_all_sessions', { includeSubagents: true, limit: 1 }) as { total: number; returned: number; sessions: unknown[] }
    expect(withSub.total).toBe(3)
    expect(withSub.returned).toBe(1)
    expect(withSub.sessions).toHaveLength(1)

    const onlyB = await adminTools('mais_list_all_sessions', { serverId: 'node-b' }) as { sessions: Array<{ sessionId: string }> }
    expect(onlyB.sessions.map(item => item.sessionId)).toEqual(['s-b'])

    await expect(adminTools('mais_list_all_sessions', { serverId: 'missing-node' })).resolves.toMatchObject({ error: 'node_not_found' })
    await expect(adminTools('mais_list_all_sessions', { limit: 500 })).rejects.toThrow('limit')
    const badQuery = await fetch(`${base}/api/native-tools/all-sessions?includeSubagents=yes`, {
      headers: { authorization: `Bearer ${adminToken}` },
    })
    expect(badQuery.status).toBe(400)
    await expect(badQuery.json()).resolves.toMatchObject({ error: 'invalid_query' })
  })
})
