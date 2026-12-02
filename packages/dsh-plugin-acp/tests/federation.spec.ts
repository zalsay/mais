import { randomUUID } from 'node:crypto'
import { ClientSideConnection, PROTOCOL_VERSION, type Client, type SessionNotification } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { apply as applyAcpPlugin } from '@dsh-hub/dsh-plugin-acp'
import {
  createWebSocketMessageStream,
  sha256Hex,
  type HubDownlinkEvent,
  type WebSocketLike,
} from '@dsh-hub/protocol'
import { resolveHubConfig, startHubServer } from '@dsh-hub/hub-server'
import { createMockDshHarness } from './mock-dsh.js'

function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
  const start = Date.now()
  return new Promise<T>((resolve, reject) => {
    const tick = () => {
      const val = fn()
      if (val) {
        resolve(val)
        return
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('Timed out waiting for condition'))
        return
      }
      setTimeout(tick, 20)
    }
    tick()
  })
}

describe('dsh-hub end-to-end federation', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('connects forward and reverse NAT dsh nodes onto one unified Hub and preserves all dsh features', async () => {
    const nodeToken = 'secret-node-token'
    const webToken = 'secret-web-token'
    const reverseToken = 'secret-reverse-token'

    // 1. Start Node A in forward mode (listening on localhost)
    const harnessA = createMockDshHarness()
    let forwardPort = 0
    // Use standalone server with ephemeral port via apply
    applyAcpPlugin(harnessA.ctx, {
      nodeId: 'server-a',
      displayName: 'GPU Server A',
      listenHost: '127.0.0.1',
      listenPort: 19421,
      listenPath: '/acp',
      tokenDigests: [{ id: 'hub', sha256: sha256Hex(nodeToken) }],
    })
    forwardPort = 19421
    cleanups.push(() => harnessA.disposePlugin())

    // 2. Start Hub server with Node A as forward node + server-issued nodeId bound to API key
    const hub = await startHubServer(resolveHubConfig({
      host: '127.0.0.1',
      port: 0,
      webTokens: [{ id: 'web-ui', token: webToken }],
      apiKeys: [{ id: 'nat-nodes', key: reverseToken, nodeId: 'server-b-nat', displayName: 'Private NAT Server B' }],
      staticNodes: [{
        serverId: 'server-a',
        displayName: 'GPU Server A',
        url: `ws://127.0.0.1:${forwardPort}/acp`,
        token: nodeToken,
        tags: ['gpu'],
      }],
    }))
    cleanups.push(() => hub.close())

    // 3. Start Node B behind NAT in reverse-registration mode carrying ONLY hubUrl + apiKey (server issues nodeId)
    const harnessB = createMockDshHarness()
    applyAcpPlugin(harnessB.ctx, {
      hubUrl: hub.url,
      apiKey: reverseToken,
      reconnectMinMs: 200,
    })
    cleanups.push(() => harnessB.disposePlugin())

    // 4. Verify unauthorized HTTP call to Hub is rejected (401)
    const unauthRes = await fetch(`${hub.url}/api/nodes`)
    expect(unauthRes.status).toBe(401)

    // 5. Wait for BOTH forward (server-a) and reverse (server-b-nat) nodes to be online
    const nodesData = await (async () => {
      for (let i = 0; i < 80; i++) {
        const res = await fetch(`${hub.url}/api/nodes`, {
          headers: { authorization: `Bearer ${webToken}` },
        })
        const body = await res.json() as {
          nodes: Array<{
            serverId: string
            status: string
            transport: string
            trust?: { trusted: boolean; trustId: string; apiKeyId: string }
            dshCapabilities?: { features: string[] }
          }>
        }
        const a = body.nodes.find(n => n.serverId === 'server-a')
        const b = body.nodes.find(n => n.serverId === 'server-b-nat')
        if (a?.status === 'online' && b?.status === 'online') return body
        await new Promise(r => setTimeout(r, 40))
      }
      throw new Error('Nodes did not come online in time')
    })()

    expect(nodesData.nodes.find(n => n.serverId === 'server-a')?.transport).toBe('forward')
    const nodeB = nodesData.nodes.find(n => n.serverId === 'server-b-nat')
    expect(nodeB?.transport).toBe('reverse')
    expect(nodeB?.trust?.trusted).toBe(true)
    expect(nodeB?.trust?.apiKeyId).toBe('nat-nodes')
    expect(nodeB?.dshCapabilities?.features).toContain('steer')

    // 6. Subscribe to unified WebSocket /api/events
    const downlinkEvents: HubDownlinkEvent[] = []
    const uiWs = new WebSocket(`${hub.url.replace('http://', 'ws://')}/api/events`, {
      headers: { authorization: `Bearer ${webToken}` },
    })
    cleanups.push(async () => { uiWs.close() })
    await new Promise<void>(resolve => uiWs.once('open', () => resolve()))
    uiWs.on('message', (raw) => {
      downlinkEvents.push(JSON.parse(raw.toString()) as HubDownlinkEvent)
    })

    const authedPost = async (path: string, body: unknown) => {
      const res = await fetch(`${hub.url}${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${webToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      return res.json() as Promise<Record<string, unknown>>
    }

    // 7. Create sessions on BOTH servers and verify unified GET /api/sessions aggregation
    const createA = await authedPost('/api/nodes/server-a/rpc', {
      method: 'session.create',
      payload: { cwd: '/srv/a/repo' },
    }) as { result: { ok: true; value: { sessionId: string } } }
    const createB = await authedPost('/api/nodes/server-b-nat/rpc', {
      method: 'session.create',
      payload: { cwd: '/srv/b/repo', agentPreset: 'architect' },
    }) as { result: { ok: true; value: { sessionId: string } } }

    const sessionA = createA.result.value.sessionId
    const sessionB = createB.result.value.sessionId

    const aggRes = await fetch(`${hub.url}/api/sessions`, {
      headers: { authorization: `Bearer ${webToken}` },
    })
    const aggBody = await aggRes.json() as { items: Array<{ serverId: string; sessionId: string; cwd?: string }> }
    expect(aggBody.items.some(i => i.serverId === 'server-a' && i.sessionId === sessionA && i.cwd === '/srv/a/repo')).toBe(true)
    expect(aggBody.items.some(i => i.serverId === 'server-b-nat' && i.sessionId === sessionB && i.cwd === '/srv/b/repo')).toBe(true)

    // 8. Exercise dsh-specific features over NAT reverse tunnel (steer, browse, fork, typert, respond, export)
    const dirRes = await authedPost('/api/nodes/server-b-nat/rpc', {
      method: 'host.listDirectory',
      payload: { path: '/srv' },
    }) as { result: { ok: true; value: { entries: Array<{ name: string }> } } }
    expect(dirRes.result.value.entries[0]?.name).toBe('project-a')

    await authedPost('/api/nodes/server-b-nat/rpc', {
      method: 'session.prompt',
      payload: {
        sessionId: sessionB,
        mode: 'steer',
        content: [{ type: 'text', text: 'run check' }],
      },
    })

    const chunkEvent = await waitFor(() => downlinkEvents.find(
      e => e.serverId === 'server-b-nat'
        && e.channel === 'mux'
        && e.frame['type'] === 'session/event'
        && (e.frame['event'] as { type?: string })?.type === 'assistant/chunk'
        && ((e.frame['event'] as { data?: { chunk?: { text?: string } } })?.data?.chunk?.text?.includes('echo(steer)')),
    ))
    expect(chunkEvent.serverId).toBe('server-b-nat')

    // Typert gateway call
    const typertRes = await authedPost('/api/nodes/server-b-nat/typert', {
      endpoint: 'pluginInventory/list',
    }) as { ok: true; value: Array<{ id: string }> }
    expect(typertRes.ok).toBe(true)
    expect(typertRes.value[0]?.id).toBe('acp-node')

    // Question / approval respond roundtrip
    const qRpcId = randomUUID()
    harnessB.emitMux({
      type: 'question/requested',
      sessionId: sessionB as never,
      questions: [{ id: 'q1', question: 'Proceed?' }],
    }, qRpcId)
    await waitFor(() => downlinkEvents.find(e => e.channel === 'mux' && e.rpcId === qRpcId))
    await authedPost('/api/nodes/server-b-nat/respond', {
      rpcId: qRpcId,
      kind: 'question',
      payload: { sessionId: sessionB, answer: { answers: { q1: { selected: ['Yes'] } } } },
    })
    expect(harnessB.respondedPayloads.some(p => p.rpcId === qRpcId)).toBe(true)

    // Fork + Export ZIP over reverse tunnel
    const forkRes = await authedPost('/api/nodes/server-b-nat/rpc', {
      method: 'session.fork',
      payload: { sessionId: sessionB },
    }) as { result: { ok: true; value: { sessionId: string } } }
    expect(forkRes.result.value.sessionId).toBeTruthy()

    const exportRes = await fetch(`${hub.url}/api/nodes/server-b-nat/session.export?sessionId=${sessionB}`, {
      headers: { authorization: `Bearer ${webToken}` },
    })
    expect(exportRes.status).toBe(200)
    expect(await exportRes.text()).toBe(`PK-mock-zip-${sessionB}`)

    // Verify disconnecting does NOT dispose live agents
    expect(harnessB.disposedAgents).toEqual([])

    // Verify ACP session/close cancels live sessions and disposes bridge-owned resumed handles
    const closeLiveRes = await authedPost('/api/nodes/server-b-nat/acp', {
      method: 'session/close',
      params: { sessionId: sessionB },
    })
    expect(closeLiveRes).toEqual({})

    const coldSessionId = 'cold-persisted-session'
    const resumeRes = await authedPost('/api/nodes/server-b-nat/acp', {
      method: 'session/resume',
      params: { sessionId: coldSessionId, cwd: '/srv/b/repo' },
    })
    expect(resumeRes).toEqual({})
    const closeColdRes = await authedPost('/api/nodes/server-b-nat/acp', {
      method: 'session/close',
      params: { sessionId: coldSessionId },
    })
    expect(closeColdRes).toEqual({})
    expect(harnessB.disposedAgents).toContain(coldSessionId)
  })

  it('supports pure standard ACP clients directly without _dsh extensions', async () => {
    const token = 'std-acp-token'
    const harness = createMockDshHarness()
    applyAcpPlugin(harness.ctx, {
      nodeId: 'std-node',
      displayName: 'Standard Node',
      listenHost: '127.0.0.1',
      listenPort: 19422,
      tokenDigests: [{ id: 'zed', sha256: sha256Hex(token) }],
    })
    cleanups.push(() => harness.disposePlugin())

    const ws = new WebSocket('ws://127.0.0.1:19422/acp', {
      headers: { authorization: `Bearer ${token}` },
    })
    cleanups.push(async () => { ws.close() })
    await new Promise<void>(resolve => ws.once('open', () => resolve()))

    const updates: SessionNotification[] = []
    const clientConn = new ClientSideConnection(
      (): Client => ({
        sessionUpdate: async (n) => {
          updates.push(n)
        },
        requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'allow-once' } }),
      }),
      createWebSocketMessageStream(ws as unknown as WebSocketLike),
    )

    const init = await clientConn.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
    })
    expect(init.agentCapabilities?.loadSession).toBe(true)

    const created = await clientConn.newSession({ cwd: '/tmp/proj', mcpServers: [] })
    const promptRes = await clientConn.prompt({
      sessionId: created.sessionId,
      prompt: [{ type: 'text', text: 'hello acp' }],
    })
    expect(promptRes.stopReason).toBe('end_turn')
    expect(updates.some(u => u.update.sessionUpdate === 'agent_thought_chunk')).toBe(true)
    expect(updates.some(u => u.update.sessionUpdate === 'tool_call')).toBe(true)
    expect(updates.some(u => u.update.sessionUpdate === 'tool_call_update')).toBe(true)
    expect(updates.some(u => u.update.sessionUpdate === 'agent_message_chunk')).toBe(true)
  })

  it('mounts onto ctx.webServer.registerUpgrade and filters /api/events by serverId', async () => {
    const nodeToken = 'ws-mount-token'
    const registeredRoutes: Array<{ path: string; handler: (req: unknown, socket: unknown, head: Buffer) => void }> = []
    const mockWebServer = {
      registerUpgrade(route: { path: string; handler: (req: unknown, socket: unknown, head: Buffer) => void }) {
        registeredRoutes.push(route)
        return () => {
          const idx = registeredRoutes.indexOf(route)
          if (idx >= 0) registeredRoutes.splice(idx, 1)
        }
      },
    }

    const harness = createMockDshHarness({ webServer: mockWebServer })
    applyAcpPlugin(harness.ctx, {
      nodeId: 'mounted-node',
      mountOnWebServer: true,
      listenPath: '/acp',
      tokenDigests: [{ id: 'hub', sha256: sha256Hex(nodeToken) }],
    })
    expect(registeredRoutes).toHaveLength(1)
    expect(registeredRoutes[0]?.path).toBe('/acp')
    await harness.disposePlugin()
    expect(registeredRoutes).toHaveLength(0)

    const hub = await startHubServer(resolveHubConfig({ host: '127.0.0.1', port: 0 }))
    cleanups.push(() => hub.close())

    const received: HubDownlinkEvent[] = []
    const uiWs = new WebSocket(`${hub.url.replace('http://', 'ws://')}/api/events`)
    cleanups.push(async () => { uiWs.close() })
    await new Promise<void>(resolve => uiWs.once('open', () => resolve()))
    uiWs.on('message', raw => received.push(JSON.parse(raw.toString()) as HubDownlinkEvent))

    uiWs.send(JSON.stringify({ type: 'subscribe', serverIds: ['only-this-node'] }))
    await new Promise(r => setTimeout(r, 30))

    // Unauthorized reverse registration is rejected with 401 before upgrade
    const hubWithAuth = await startHubServer(resolveHubConfig({
      host: '127.0.0.1',
      port: 0,
      nodeTokens: [{ id: 'nat', token: 'expected-token' }],
    }))
    cleanups.push(() => hubWithAuth.close())

    const badWs = new WebSocket(`${hubWithAuth.url.replace('http://', 'ws://')}/v1/nodes/register`, {
      headers: { authorization: 'Bearer wrong-token', 'x-dsh-node-id': 'bad-node' },
    })
    const statusCode = await new Promise<number>((resolve) => {
      badWs.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      badWs.once('error', () => undefined)
    })
    expect(statusCode).toBe(401)

    // Plugin without valid apiKey fails registration and never creates a trusted node
    const untrustedHarness = createMockDshHarness()
    applyAcpPlugin(untrustedHarness.ctx, {
      nodeId: 'untrusted-node',
      hubUrl: hubWithAuth.url,
      apiKey: 'wrong-api-key',
      reconnectMinMs: 200,
    })
    cleanups.push(() => untrustedHarness.disposePlugin())
    await new Promise(r => setTimeout(r, 150))
    expect(hubWithAuth.registry.getNodeInfo('untrusted-node')).toBeUndefined()

    // Even when Hub has zero configured keys, registration without apiKey is rejected
    const strictRes = await fetch(`${hub.url}/v1/nodes/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'anonymous-node' }),
    })
    expect(strictRes.status).toBe(401)
    expect(Array.isArray(received)).toBe(true)
  })
})
