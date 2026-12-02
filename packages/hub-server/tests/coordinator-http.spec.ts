import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { createWebSocketMessageStream } from '@dsh-hub/protocol'
import { expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { resolveHubConfig, startHubServer } from '../src/index.js'

it('dispatches two turns over one real ACP WebSocket and an authenticated private MCP tool, retaining both session IDs', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mais-coordinator-'))
  const listener = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  let hub: Awaited<ReturnType<typeof startHubServer>> | undefined
  const childSessions = new Map<string, string>()
  let paused = false
  let release = () => {}
  const hold = new Promise<void>(resolve => { release = resolve })
  listener.on('connection', ws => new AgentSideConnection(conn => ({
    initialize: async () => ({ protocolVersion: PROTOCOL_VERSION }),
    authenticate: async () => {},
    newSession: async ({ cwd }) => {
      expect(cwd).toBe(work)
      const id = `child-${childSessions.size + 1}`
      childSessions.set(id, '')
      return { sessionId: id }
    },
    cancel: async () => {},
    prompt: async ({ sessionId, prompt }) => {
      const first = childSessions.get(sessionId)
      const text = prompt[0]?.type === 'text' ? prompt[0].text : ''
      if (text === 'hold the child') { paused = true; await hold }
      if (first === '') childSessions.set(sessionId, text)
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: first || text } } })
      return { stopReason: 'end_turn' }
    },
  }), createWebSocketMessageStream(ws)))

  try {
    await new Promise(resolve => listener.once('listening', resolve))
    const address = listener.address() as { port: number }
    hub = await startHubServer(resolveHubConfig({ host: '127.0.0.1', port: 0, usersFile: join(work, 'users.yaml'),
      staticNodes: [{ serverId: 'worker-a', url: `ws://127.0.0.1:${address.port}`, token: '' }],
      coordinator: { command: process.execPath, cwd: work, args: [fileURLToPath(new URL('./fixtures/coordinator-main.mjs', import.meta.url))], workers: [{ serverId: 'worker-a', cwd: work }] },
    }))
    const app = hub
    await vi.waitFor(() => expect(app.registry.getConnection('worker-a')).toBeTruthy())
    const post = (path: string, body: object, token?: string) => fetch(`${app.url}${path}`, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    })
    const path = '/api/coordinator/turn'
    expect((await post(path, { text: 'anonymous' })).status).toBe(401)
    const setup = await post('/api/auth/setup', { username: 'alice', password: 'test-password' })
    expect(setup.ok).toBe(true)
    const { token } = await setup.json() as { token: string }
    const run = async (text: string) => {
      const res = await post(path, { text }, token)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/x-ndjson')
      return (await res.text()).trim().split('\n').map(line => JSON.parse(line))
    }
    const first = await run('remember the test value')
    expect(first).toContainEqual({ type: 'text', text: 'main-1/1: remember the test value' })
    const follow = await run('recall the previous turn')
    expect(follow).toContainEqual({ type: 'text', text: 'main-1/2: remember the test value' })
    for (const events of [first, follow]) {
      expect(events).toContainEqual({ type: 'worker', serverId: 'worker-a', sessionId: 'child-1', status: 'running' })
      expect(events.at(-1)).toEqual({ type: 'done' })
    }
    const denied = await run('bad target')
    expect(denied).toContainEqual({ type: 'text', text: 'main-1/3: Execution node is not allow-listed or offline' })
    expect(childSessions.size).toBe(1)

    const active = run('hold the child')
    try {
      await vi.waitFor(() => expect(paused).toBe(true))
      expect((await post(path, { text: 'overlap' }, token)).status).toBe(409)
      const direct = await post('/api/nodes/worker-a/rpc', { method: 'session.prompt', payload: { sessionId: 'child-1', content: [{ type: 'text', text: 'overlap' }] } }, token)
      expect(direct.status).toBe(409)
      expect(await direct.json()).toMatchObject({ error: 'session_busy' })
    } finally { release(); await active }
  } finally {
    release()
    await hub?.close()
    for (const client of listener.clients) client.terminate()
    await new Promise(resolve => listener.close(resolve))
    await rm(work, { recursive: true, force: true })
  }
})
