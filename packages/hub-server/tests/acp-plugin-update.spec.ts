import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildHubApp } from '../src/app.js'
import { resolveHubConfig } from '../src/config.js'
import type { NodeRegistry } from '../src/node-registry.js'
import type { HubNodeInfo } from '@dsh-hub/protocol'
import { UserStore } from '../src/user-store.js'
import { apply as mountBotTools, Config as botToolsConfig } from '../../dsh-plugin-acp/src/bot-tools.js'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('admin ACP plugin update notifications', () => {
  it('creates a new session and starts an update prompt only on outdated DSH ACP nodes', async () => {
    const dir = mkdtempSync(join('/tmp', 'hub-acp-plugin-update-'))
    tempDirs.push(dir)
    const webDistDir = join(dir, 'web')
    const pluginsDir = join(webDistDir, 'plugins')
    mkdirSync(pluginsDir, { recursive: true })
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html>')
    writeFileSync(join(pluginsDir, 'dsh-plugin-acp-0.0.9.tgz'), 'old package')
    writeFileSync(join(pluginsDir, 'dsh-plugin-acp-0.0.10.tgz'), 'latest package')
    writeFileSync(join(pluginsDir, 'dsh-plugin-acp-not-a-version.tgz'), 'ignored package')

    const nodes: HubNodeInfo[] = [
      { serverId: 'old-dsh', displayName: 'Old DSH', status: 'online', transport: 'reverse', agentInfo: { name: 'dsh-plugin-acp', version: '0.0.9' } },
      { serverId: 'current-dsh', displayName: 'Current DSH', status: 'online', transport: 'reverse', agentInfo: { name: 'dsh-plugin-acp', version: '0.0.10' } },
      { serverId: 'muse', displayName: 'Muse', status: 'online', transport: 'reverse', agentInfo: { name: 'muse-agent-acp', version: '0.0.1' } },
      { serverId: 'other-acp', displayName: 'Other ACP', status: 'online', transport: 'reverse', agentInfo: { name: 'codex-acp', version: '0.0.1' } },
      { serverId: 'offline-dsh', displayName: 'Offline DSH', status: 'offline', transport: 'reverse', agentInfo: { name: 'dsh-plugin-acp', version: '0.0.8' } },
    ]
    const calls: Array<{ serverId: string; method: string; payload: unknown }> = []
    const connections = new Map(nodes.filter(node => node.serverId !== 'offline-dsh').map(node => [node.serverId, {
      async callRpc(method: string, payload: unknown) {
        calls.push({ serverId: node.serverId, method, payload })
        if (method === 'session.create') {
          return { rpcId: 'create', result: { ok: true as const, value: { sessionId: `new-${node.serverId}` } } }
        }
        return new Promise<never>(() => {})
      },
    }]))
    const fakeRegistry = {
      listNodes: () => nodes,
      getConnection: (serverId: string) => connections.get(serverId),
      closeAll: async () => {},
    } as unknown as NodeRegistry
    const config = resolveHubConfig({
      port: 0,
      webDistDir,
      usersFile: join(dir, 'users.yaml'),
    })
    const { app, userStore } = await buildHubApp(config, fakeRegistry)
    userStore.createUser({ username: 'admin', password: 'test-password', role: 'admin' })
    userStore.createUser({ username: 'member', password: 'test-password', role: 'user' })
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const address = app.server.address() as { port: number }
    const base = `http://127.0.0.1:${address.port}`
    const login = async (username: string) => {
      const response = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'test-password' }),
      })
      return (await response.json() as { token: string }).token
    }
    const endpoint = `${base}/api/nodes/acp-plugin-update-notifications`
    const memberResponse = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${await login('member')}` },
    })
    expect(memberResponse.status).toBe(403)

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${await login('admin')}` },
    })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      targetVersion: '0.0.10',
      notified: [{ serverId: 'old-dsh', sessionId: 'new-old-dsh', status: 'started' }],
      failed: [{ serverId: 'offline-dsh', status: 'failed', reason: 'node_offline' }],
      upToDate: 1,
    })
    expect(calls.map(call => [call.serverId, call.method])).toEqual([
      ['old-dsh', 'session.create'],
      ['old-dsh', 'session.prompt'],
    ])
    const prompt = calls.find(call => call.method === 'session.prompt')?.payload as {
      sessionId: string
      content: Array<{ text: string }>
    }
    expect(prompt.sessionId).toBe('new-old-dsh')
    expect(prompt.content[0]?.text).toContain('/plugins/dsh-plugin-acp-0.0.10.tgz')
  })
})

describe('native tools ACP plugin update notifications', () => {
  it('enforces native-tools admin binding and runs the tool end to end', async () => {
    const dir = mkdtempSync(join('/tmp', 'hub-native-acp-update-'))
    tempDirs.push(dir)
    const webDistDir = join(dir, 'web')
    mkdirSync(join(webDistDir, 'plugins'), { recursive: true })
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html>')
    writeFileSync(join(webDistDir, 'plugins', 'dsh-plugin-acp-0.0.10.tgz'), 'latest package')

    const adminToken = 'native-admin-tools-token-0123456789abcdef'
    const memberToken = 'native-member-tools-token-0123456789abcde'
    vi.stubEnv('ACPU_ADMIN_TOKEN', adminToken)
    vi.stubEnv('ACPU_MEMBER_TOKEN', memberToken)

    const usersFile = join(dir, 'users.yaml')
    const seedUsers = new UserStore(usersFile)
    const adminUser = seedUsers.createUser({ username: 'admin', password: 'test-password', role: 'admin' })
    const memberUser = seedUsers.createUser({ username: 'member', password: 'test-password', role: 'user' })

    const nodes: HubNodeInfo[] = [
      { serverId: 'old-dsh', displayName: 'Old DSH', status: 'online', transport: 'reverse', agentInfo: { name: 'dsh-plugin-acp', version: '0.0.9' } },
      { serverId: 'current-dsh', displayName: 'Current DSH', status: 'online', transport: 'reverse', agentInfo: { name: 'dsh-plugin-acp', version: '0.0.10' } },
      { serverId: 'offline-dsh', displayName: 'Offline DSH', status: 'offline', transport: 'reverse', agentInfo: { name: 'dsh-plugin-acp', version: '0.0.8' } },
    ]
    const calls: Array<{ serverId: string; method: string }> = []
    const connections = new Map(nodes.filter(node => node.serverId !== 'offline-dsh').map(node => [node.serverId, {
      async callRpc(method: string) {
        calls.push({ serverId: node.serverId, method })
        if (method === 'session.create') {
          return { rpcId: 'create', result: { ok: true as const, value: { sessionId: `tool-${node.serverId}` } } }
        }
        return { rpcId: 'prompt', result: { ok: true as const, value: {} } }
      },
    }]))
    const fakeRegistry = {
      listNodes: () => nodes,
      getConnection: (serverId: string) => connections.get(serverId),
      closeAll: async () => {},
    } as unknown as NodeRegistry
    const config = resolveHubConfig({
      port: 0,
      webDistDir,
      usersFile,
      nativeWeb: {
        accounts: [
          { username: adminUser.username, userCreatedAt: adminUser.createdAt, toolsTokenEnv: 'ACPU_ADMIN_TOKEN' },
          { username: memberUser.username, userCreatedAt: memberUser.createdAt, toolsTokenEnv: 'ACPU_MEMBER_TOKEN' },
        ],
      },
    })
    const { app, userStore } = await buildHubApp(config, fakeRegistry)
    expect(userStore.getUser('admin')?.role).toBe('admin')
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const address = app.server.address() as { port: number }
    const base = `http://127.0.0.1:${address.port}`
    const endpoint = `${base}/api/native-tools/acp-plugin-update-notifications`
    const post = (token?: string) => fetch(endpoint, {
      method: 'POST',
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    })

    expect((await post()).status).toBe(401)
    expect((await post(adminToken + 'x')).status).toBe(401)
    const memberResponse = await post(memberToken)
    expect(memberResponse.status).toBe(403)
    await expect(memberResponse.json()).resolves.toMatchObject({ error: 'admin_required' })
    expect(calls).toEqual([])

    const registered = new Map<string, ToolDefinition>()
    const ctx = { tools: { register(tool: ToolDefinition) { registered.set(tool.name, tool); return () => {} } } } as unknown as Context
    mountBotTools(ctx, botToolsConfig({ hubUrl: base, tokenEnv: 'ACPU_ADMIN_TOKEN', mode: 'joined' }))
    const exec = { signal: new AbortController().signal } as never
    const value = await registered.get('mais_notify_acp_plugin_update')!.execute({}, exec) as {
      targetVersion: string; notified: Array<{ serverId: string; sessionId: string }>; upToDate: number
    }
    expect(value).toMatchObject({
      targetVersion: '0.0.10',
      notified: [{ serverId: 'old-dsh', sessionId: 'tool-old-dsh' }],
      upToDate: 1,
    })
    await vi.waitFor(() => {
      expect(calls).toEqual([{ serverId: 'old-dsh', method: 'session.create' }, { serverId: 'old-dsh', method: 'session.prompt' }])
    })
  })
})
