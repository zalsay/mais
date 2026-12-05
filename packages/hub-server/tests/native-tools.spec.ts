import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { sha256Hex } from '@dsh-hub/protocol'
import { BotDispatchLedger } from '../src/bot-dispatch-ledger.js'
import { joinedBotsFor } from '../src/bot-session-access.js'
import type { NodeRegistry } from '../src/node-registry.js'
import { resolveHubConfig, startHubServer, UserStore } from '../src/index.js'

const aliceTools = 'alice-tools-token-'.padEnd(48, 'a')
const bobTools = 'bob-tools-token-'.padEnd(48, 'b')
const aliceLaunch = 'alice-launch-token-'.padEnd(48, 'l')
const bobLaunch = 'bob-launch-token-'.padEnd(48, 'm')

it('exposes owner-scoped Mais tools to the native DSH instance and rejects everyone else', async () => {
  vi.stubEnv('NATIVE_TOOLS_TEST_ALICE', aliceTools)
  vi.stubEnv('NATIVE_TOOLS_TEST_BOB', bobTools)
  vi.stubEnv('NATIVE_TOOLS_TEST_LAUNCH_A', aliceLaunch)
  vi.stubEnv('NATIVE_TOOLS_TEST_LAUNCH_B', bobLaunch)
  vi.stubEnv('NATIVE_TOOLS_TEST_PROXY', 'private-proxy-secret-'.padEnd(40, 'p'))
  const work = await mkdtemp(join(tmpdir(), 'mais-native-tools-'))
  const usersFile = join(work, 'users.yaml')
  const users = new UserStore(usersFile)
  users.createUser({ username: 'alice', password: 'test-password', role: 'admin' })
  users.createUser({ username: 'bob', password: 'test-password', role: 'user' })
  const hub = await startHubServer(resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile,
    nativeWeb: {
      proxySecretEnv: 'NATIVE_TOOLS_TEST_PROXY', publicOrigin: 'https://mais.example.test',
      accounts: [
        { username: 'alice', userCreatedAt: users.getUser('alice')!.createdAt, routeId: 'alice-native-route',
          mainSessionId: 'session-11111111-1111-4111-8111-111111111111', origin: 'http://127.0.0.1:65531',
          tokenEnv: 'NATIVE_TOOLS_TEST_LAUNCH_A', toolsTokenEnv: 'NATIVE_TOOLS_TEST_ALICE' },
        { username: 'bob', userCreatedAt: users.getUser('bob')!.createdAt, routeId: 'bob-native-route-1',
          mainSessionId: 'session-22222222-2222-4222-8222-222222222222', origin: 'http://127.0.0.1:65532',
          tokenEnv: 'NATIVE_TOOLS_TEST_LAUNCH_B', toolsTokenEnv: 'NATIVE_TOOLS_TEST_BOB' },
      ],
    },
    coordinator: { transport: 'acp', command: '/bin/true', cwd: work, stateFile: join(work, 'coordinator.sqlite'),
      workers: [{ serverId: 'worker-node-1', cwd: work }] },
  }))
  const endpoint = `${hub.url}/api/native-tools/mcp`
  const rpc = async (token: string | undefined, body: object, id = 1) => {
    const res = await fetch(endpoint, { method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    }, body: JSON.stringify({ jsonrpc: '2.0', id, ...body }) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : undefined }
  }
  try {
    expect((await rpc(undefined, { method: 'tools/list', params: {} })).status).toBe(401)
    expect((await rpc('not-a-tools-token', { method: 'tools/list', params: {} })).status).toBe(401)
    const init = await rpc(aliceTools, { method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' },
    } })
    expect(init.status).toBe(200)
    expect(init.body.result.protocolVersion).toBeTruthy()
    const list = await rpc(aliceTools, { method: 'tools/list', params: {} }, 2)
    const names = list.body.result.tools.map((tool: { name: string }) => tool.name)
    for (const name of ['list_bots', 'list_workers', 'delegate', 'delegate_many', 'handoff', 'list_children',
      'list_tasks', 'create_task', 'update_task', 'list_schedules', 'create_schedule', 'cancel_schedule',
      'remember', 'recall', 'forget']) expect(names).toContain(name)
    expect(names).not.toContain('send_message')
    const workerTool = list.body.result.tools.find((tool: { name: string }) => tool.name === 'list_workers')
    expect(workerTool.description).toContain('NOT a Bot')
    const call = async (token: string, name: string, args: object, id: number) => {
      const result = await rpc(token, { method: 'tools/call', params: { name, arguments: args } }, id)
      expect(result.status).toBe(200)
      const payload = result.body.result
      expect(payload.isError ?? false).toBe(false)
      return JSON.parse(payload.content[0].text)
    }
    expect((await call(aliceTools, 'list_bots', {}, 11)).bots).toEqual([])
    expect((await call(aliceTools, 'remember', { key: 'note', value: 'alice-only' }, 3)).value).toBe('alice-only')
    expect((await call(aliceTools, 'recall', { key: 'note' }, 4)).entries[0].value).toBe('alice-only')
    expect((await call(bobTools, 'recall', { key: 'note' }, 5)).entries).toEqual([])
    const task = await call(aliceTools, 'create_task', { title: '恢复的 Bot 功能' }, 6)
    expect(task.title).toBe('恢复的 Bot 功能')
    expect((await call(aliceTools, 'list_tasks', {}, 7)).tasks).toHaveLength(1)
    expect((await call(bobTools, 'list_tasks', {}, 8)).tasks).toEqual([])
    const workers = await call(aliceTools, 'list_workers', {}, 9)
    expect(workers).toHaveLength(1)
    expect(workers[0]).toMatchObject({ name: 'worker-node-1', online: false })
    expect(workers[0].workerId).toMatch(/^worker_[0-9a-f]{16}$/)
    const rejected = await rpc(aliceTools, { method: 'tools/call', params: { name: 'delegate', arguments: {
      workerId: 'not-listed', task: 'must fail',
    } } }, 10)
    expect(rejected.body.result.isError).toBe(true)
    expect(rejected.body.result.content[0].text).toContain('allow-listed')
  } finally {
    await hub.close()
    await rm(work, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
})

it('lists only sessions explicitly joined into Mais Bot, never execution workers', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mais-joined-bots-'))
  const ledger = await BotDispatchLedger.open(join(work, 'ledger.sqlite'))
  const registry = { getConnection: (serverId: string) => serverId === 'node-online' ? {} : undefined } as unknown as NodeRegistry
  try {
    const owner = JSON.stringify(['alice', '2026-12-04T12:00:00.000Z'])
    const botId = `mais_builtin:${sha256Hex(owner)}`
    ledger.saveGrant(botId, { serverId: 'node-online', sessionId: 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, '研究助手', true)
    ledger.saveGrant(botId, { serverId: 'node-offline', sessionId: 'session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, '写作助手', false)
    expect(joinedBotsFor(ledger, registry, owner)).toEqual([
      { shareId: expect.any(String), label: '研究助手', serverId: 'node-online',
        sessionId: 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', online: true, canSend: true },
      { shareId: expect.any(String), label: '写作助手', serverId: 'node-offline',
        sessionId: 'session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', online: false, canSend: false },
    ])
    expect(joinedBotsFor(ledger, registry, JSON.stringify(['bob', '2026-12-04T12:00:00.000Z']))).toEqual([])
    expect(joinedBotsFor(undefined, registry, owner)).toEqual([])
  } finally {
    ledger.close()
    await rm(work, { recursive: true, force: true })
  }
})
