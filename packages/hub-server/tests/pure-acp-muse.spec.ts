import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { createWebSocketMessageStream, sha256Hex, type HubDownlinkEvent } from '@dsh-hub/protocol'
import { createMuseAcpAgent, startWakeControlServer, WakeQueue } from '../../muse-agent-acp/src/index.js'
import { WebSocketServer } from 'ws'
import { resolveHubConfig, startHubServer } from '../src/index.js'

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} }
const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop()
})

async function setupMuseHub(options: {
  nodePromptOutboxFile?: string
  nodesFile?: string
  botShare?: { token: string; shareId: string; ledgerFile: string }
} = {}) {
  const queue = new WakeQueue()
  const sharedSessionId = options.botShare ? queue.ensureProactiveSession() : undefined
  let wss: WebSocketServer | undefined

  const makeAgent = createMuseAcpAgent({ queue, nodeId: 'muse-1', displayName: 'Muse-1', logger: silentLogger, promptTimeoutMs: 5000 })
  const startNodeServer = async (port: number): Promise<WebSocketServer> => {
    const server = new WebSocketServer({ host: '127.0.0.1', port })
    server.on('connection', socket => new AgentSideConnection(makeAgent, createWebSocketMessageStream(socket)))
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    return server
  }
  const stopNodeServer = async (): Promise<void> => {
    const server = wss
    wss = undefined
    if (!server) return
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    })
  }
  cleanups.push(stopNodeServer)
  wss = await startNodeServer(0)
  const nodePort = (wss.address() as { port: number }).port

  const config = resolveHubConfig({
    host: '127.0.0.1',
    port: 0,
    reconnectMinMs: 200,
    reconnectMaxMs: 500,
    webTokens: [{ id: 'web', token: 'web-secret' }],
    staticNodes: [{ serverId: 'muse-1', displayName: 'Muse-1', url: `ws://127.0.0.1:${nodePort}`, token: '' }],
    ...(options.nodesFile ? { nodesFile: options.nodesFile } : {}),
    ...(options.nodePromptOutboxFile ? { nodePromptOutboxFile: options.nodePromptOutboxFile } : {}),
    ...(options.botShare && sharedSessionId ? {
      botDispatchLedgerFile: options.botShare.ledgerFile,
      botSessionAccess: [{
        id: 'muse-bot',
        sha256: sha256Hex(options.botShare.token),
        sessions: [{
          shareId: options.botShare.shareId,
          serverId: 'muse-1',
          sessionId: sharedSessionId,
          canSend: true,
        }],
      }],
    } : {}),
  })
  let hub = await startHubServer(config)
  cleanups.push(() => hub.close())

  await vi.waitFor(() => expect(hub.registry.getConnection('muse-1')?.isDshNode).toBe(false))

  const events: HubDownlinkEvent[] = []
  const unsub = hub.registry.subscribe(event => events.push(event))
  cleanups.push(async () => unsub())

  const callRpc = async <T = unknown>(method: string, payload: unknown = {}, rpcId?: string) => {
    const res = await fetch(`${hub.url}/api/nodes/muse-1/rpc`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer web-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ method, payload, ...(rpcId ? { rpcId } : {}) }),
    })
    return { status: res.status, body: await res.json() as { rpcId: string; result: { ok: boolean; value?: T; error?: { code: string; message: string } } } }
  }

  const restartHub = async (waitForConnection = true) => {
    await hub.close()
    hub = await startHubServer(config)
    if (waitForConnection) {
      await vi.waitFor(() => expect(hub.registry.getConnection('muse-1')?.isDshNode).toBe(false))
    }
  }
  const disconnectNode = async () => {
    await stopNodeServer()
    await vi.waitFor(() => expect(hub.registry.getConnection('muse-1')).toBeUndefined())
  }
  const reconnectNode = async () => {
    wss = await startNodeServer(nodePort)
    await vi.waitFor(() => expect(hub.registry.getConnection('muse-1')?.isDshNode).toBe(false))
  }
  return {
    queue,
    events,
    callRpc,
    restartHub,
    disconnectNode,
    reconnectNode,
    sharedSessionId,
    getHub: () => hub,
  }
}

it('handles session creation, directory fallback, prompt delivery, streaming replies, and history for a Muse pure ACP node', async () => {
  const { queue, events, callRpc } = await setupMuseHub()

  const dir = await callRpc<{ path: string; entries: unknown[] }>('host.listDirectory', {})
  expect(dir.body.result.ok).toBe(true)
  expect(dir.body.result.value).toEqual({ path: '/', ancestors: [], home: '/', entries: [] })

  const presets = await callRpc<{ presets: unknown[] }>('agentPreset.list', {})
  expect(presets.body.result).toEqual({ ok: true, value: { presets: [] } })

  const created = await callRpc<{ sessionId: string }>('session.create', { cwd: '/' })
  expect(created.body.result.ok).toBe(true)
  const sessionId = created.body.result.value!.sessionId
  expect(sessionId).toBeTruthy()

  const initialHistory = await callRpc<{ events: unknown[]; hasMore: boolean }>('session.history', { sessionId, maxMessages: 50 })
  expect(initialHistory.body.result).toEqual({ ok: true, value: { events: [], hasMore: false } })

  const sent = await callRpc<{ accepted: boolean }>('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'hello muse' }],
  })
  expect(sent.body.result).toEqual({ ok: true, value: { accepted: true } })

  await vi.waitFor(() => expect(queue.listPending().map(item => item.text)).toEqual(['hello muse']))

  // Concurrent prompt while waiting in wake queue fails cleanly with conflict
  const duplicate = await callRpc('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'second' }],
  })
  expect(duplicate.body.result.ok).toBe(false)
  expect(duplicate.body.result.error?.code).toBe('conflict')

  // Resolve in Muse wake queue and verify ACP chunk + turn end downlink events
  expect(queue.resolve(sessionId, { text: 'hi from muse', state: 'completed' })).toBe(true)

  await vi.waitFor(() => {
    const turnEnd = events.find(
      ev => ev.channel === 'mux'
        && ev.frame['type'] === 'session/event'
        && (ev.frame['event'] as { type?: string })?.type === 'turn/end',
    )
    expect(turnEnd).toBeDefined()
  })

  expect(events.some(
    ev => ev.channel === 'acp'
      && ev.notification.update.sessionUpdate === 'agent_message_chunk'
      && ev.notification.update.content.type === 'text'
      && ev.notification.update.content.text === 'hi from muse',
  )).toBe(true)

  const history = await callRpc<{ events: Array<{ event: { type: string; data: Record<string, unknown> } }> }>(
    'session.history',
    { sessionId, maxMessages: 50 },
  )
  expect(history.body.result.ok).toBe(true)
  const types = history.body.result.value!.events.map(e => e.event.type)
  expect(types).toEqual(['turn/start', 'user/message', 'assistant/chunk', 'turn/end'])
})

it('surfaces both immediate unknown-session failures and async Muse failures cleanly', async () => {
  const { queue, events, callRpc } = await setupMuseHub()

  const unknownRes = await callRpc('session.prompt', {
    sessionId: 'missing-session',
    mode: 'queue',
    content: [{ type: 'text', text: 'hello?' }],
  })
  expect(unknownRes.body.result.ok).toBe(false)
  expect(unknownRes.body.result.error?.message).toContain('Unknown session')

  const created = await callRpc<{ sessionId: string }>('session.create', { cwd: '/' })
  const sessionId = created.body.result.value!.sessionId
  const sent = await callRpc<{ accepted: boolean }>('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'fail later' }],
  })
  expect(sent.body.result).toEqual({ ok: true, value: { accepted: true } })
  await vi.waitFor(() => expect(queue.listPending()).toHaveLength(1))

  queue.resolve(sessionId, { text: 'muse internal failure', state: 'failed' })

  await vi.waitFor(() => {
    const errEvent = events.find(
      ev => ev.channel === 'host' && ev.frame['type'] === 'host/agent-error',
    )
    expect(errEvent).toBeDefined()
    expect(String((errEvent as Extract<HubDownlinkEvent, { channel: 'host' }>).frame['message'])).toContain('muse internal failure')
  })
})


it('streams multiple Muse messages without ending the turn, preserves them after Hub restart, and rejects stale task IDs', async () => {
  const { queue, events, callRpc, restartHub } = await setupMuseHub()
  const wake = await startWakeControlServer(queue, '127.0.0.1', 0)
  cleanups.push(wake.close)
  const base = `http://127.0.0.1:${wake.port}`
  const { body } = await callRpc<{ sessionId: string }>('session.create', { cwd: '/' })
  const { sessionId } = body.result.value!
  const prompt = (text: string) => callRpc('session.prompt', { sessionId, mode: 'queue', content: [{ type: 'text', text }] })
  const takeTask = async () => vi.waitFor(async () => {
    const { items } = await (await fetch(`${base}/pending`)).json() as { items: { id: string }[] }
    expect(items).toHaveLength(1)
    return items[0]!.id
  })
  const reply = (text: string, state?: string, taskId?: string) => fetch(`${base}/resolve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, taskId, text, state }),
  })
  const turnEnded = () => events.some(ev => ev.channel === 'mux' && ev.frame['type'] === 'session/event'
    && (ev.frame['event'] as { type?: string })?.type === 'turn/end')
  const chunks = () => events.flatMap(ev => {
    if (ev.channel !== 'acp') return []
    const update = ev.notification.update
    return update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
      ? [{ id: update.messageId, text: update.content.text }] : []
  })
  const history = async () => {
    const result = await callRpc<{ events: Array<{ event: { type: string; data: { messageId?: string; chunk?: { text: string } } } }> }>(
      'session.history', { sessionId, maxMessages: 50 },
    )
    return result.body.result.value!.events.filter(({ event }) => event.type === 'assistant/chunk')
      .map(({ event }) => ({ id: event.data.messageId, text: event.data.chunk?.text }))
  }

  expect((await prompt('do the work')).body.result.ok).toBe(true)
  const first = await takeTask()
  expect((await reply('invalid', 'in-progres', first)).status).toBe(400)
  expect((await reply('收到了', 'in-progress', first)).status).toBe(200)
  await vi.waitFor(() => expect(chunks().map(chunk => chunk.text)).toEqual(['收到了']))
  expect(turnEnded()).toBe(false)
  expect((await prompt('not a second turn yet')).body.result.error?.code).toBe('conflict')
  expect((await reply('未带待办 ID', 'completed')).status).toBe(404)
  const progress = '进'.repeat(4000) + '度已更新'
  expect((await reply(progress, 'in-progress', first)).status).toBe(200)
  expect((await reply('结果已完成', 'completed', first)).status).toBe(200)
  await vi.waitFor(() => expect(turnEnded()).toBe(true))
  const [ack, part1, part2, final] = chunks()
  expect(chunks()).toHaveLength(4)
  expect(part1!.id).toBe(part2!.id)
  expect(new Set([ack!.id, part1!.id, final!.id]).size).toBe(3)
  expect([ack!.id, part1!.id, final!.id]).not.toContain(undefined)
  const outputs = [ack, { id: part1!.id, text: progress }, final]
  expect(await history()).toEqual(outputs)

  await restartHub()
  expect(await history()).toEqual(outputs)
  expect((await prompt('next')).body.result.ok).toBe(true)
  const second = await takeTask()
  expect((await reply('迟到的旧进度', 'in-progress', first)).status).toBe(404)
  expect((await reply('迟到的旧结果', 'completed', first)).status).toBe(404)
  expect((await reply('旧客户端的单条回复')).status).toBe(200)
  await vi.waitFor(async () => expect((await history()).map(output => output.text)).toEqual(['收到了', progress, '结果已完成', '旧客户端的单条回复']))
  expect(second).not.toBe(first)
})

it('retains a dispatched prompt in the Hub outbox until the node acknowledges completion', async () => {
  const { queue, callRpc, getHub } = await setupMuseHub()
  const { body } = await callRpc<{ sessionId: string }>('session.create', { cwd: '/' })
  const sessionId = body.result.value!.sessionId

  const sent = await callRpc('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'hold until ack' }],
  }, 'prompt-1')
  expect(sent.body.result.ok).toBe(true)
  await vi.waitFor(() => expect(queue.listPending().map(item => item.id)).toEqual(['prompt-1']))
  expect(getHub().registry.pendingPrompts('muse-1').map(item => item.promptId)).toEqual(['prompt-1'])

  expect(queue.resolve(sessionId, { text: 'done', state: 'completed' }, 'prompt-1')).toBe(true)
  await vi.waitFor(() => expect(getHub().registry.pendingPrompts('muse-1')).toEqual([]))
})

it('recovers an in-flight prompt after a tunnel drop without enqueuing it twice', async () => {
  const { queue, callRpc, getHub } = await setupMuseHub()
  const { body } = await callRpc<{ sessionId: string }>('session.create', { cwd: '/' })
  const sessionId = body.result.value!.sessionId

  await callRpc('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'survive the drop' }],
  }, 'prompt-drop')
  await vi.waitFor(() => expect(queue.listPending().map(item => item.id)).toEqual(['prompt-drop']))
  expect(getHub().registry.pendingPrompts('muse-1').map(item => item.promptId)).toEqual(['prompt-drop'])

  const previous = getHub().registry.getConnection('muse-1')
  previous?.close('simulated tunnel drop')
  await vi.waitFor(() => {
    const current = getHub().registry.getConnection('muse-1')
    expect(current).toBeDefined()
    expect(current).not.toBe(previous)
  })
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(queue.size).toBe(1)

  expect(queue.resolve(sessionId, { text: 'finished after drop', state: 'completed' }, 'prompt-drop')).toBe(true)
  await vi.waitFor(() => expect(getHub().registry.pendingPrompts('muse-1')).toEqual([]))
})

it('reloads unacknowledged prompts from disk and delivers them after a Hub restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-prompt-outbox-'))
  const outboxFile = join(dir, 'prompts.json')
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }) })
  const { queue, callRpc, restartHub, getHub } = await setupMuseHub({ nodePromptOutboxFile: outboxFile })
  const { body } = await callRpc<{ sessionId: string }>('session.create', { cwd: '/' })
  const sessionId = body.result.value!.sessionId

  getHub().registry.enqueuePrompt('muse-1', sessionId, 'queued before restart', 'prompt-restart')
  await restartHub()

  await vi.waitFor(() => expect(queue.listPending().map(item => item.id)).toEqual(['prompt-restart']))
  expect(queue.resolve(sessionId, { text: 'delivered after restart', state: 'completed' }, 'prompt-restart')).toBe(true)
  await vi.waitFor(() => expect(getHub().registry.pendingPrompts('muse-1')).toEqual([]))
})

it('queues RPC and Mais Bot messages for an offline Muse node and delivers them after reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-muse-offline-'))
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }) })
  const botToken = `mais_share_${'d'.repeat(64)}`
  const { queue, callRpc, restartHub, disconnectNode, reconnectNode, sharedSessionId, getHub } = await setupMuseHub({
    nodesFile: join(dir, 'nodes.json'),
    nodePromptOutboxFile: join(dir, 'prompts.json'),
    botShare: { token: botToken, shareId: 'muse-share', ledgerFile: join(dir, 'dispatch.sqlite') },
  })
  expect(sharedSessionId).toBeTruthy()

  await disconnectNode()
  await restartHub(false)
  await vi.waitFor(() => expect(getHub().registry.getNodeInfo('muse-1')?.status).not.toBe('online'))
  expect(getHub().registry.getNodeInfo('muse-1')).toMatchObject({
    agentInfo: { name: 'muse-agent-acp' },
    acceptsOfflinePrompts: true,
  })

  const steer = await callRpc('session.prompt', {
    sessionId: sharedSessionId,
    mode: 'steer',
    content: [{ type: 'text', text: 'do not steer offline' }],
  })
  expect(steer.status).toBe(409)
  expect(steer.body).toMatchObject({ error: 'offline_queue_only' })
  const image = await callRpc('session.prompt', {
    sessionId: sharedSessionId,
    mode: 'queue',
    content: [{ type: 'image', mediaType: 'image/png', data: 'AA==' }],
  })
  expect(image.status).toBe(400)
  expect(image.body).toMatchObject({ error: 'offline_prompt_text_only' })

  const rpc = await callRpc('session.prompt', {
    sessionId: sharedSessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'offline from rpc' }],
  }, 'offline-rpc-1')
  expect(rpc.status).toBe(200)
  expect(rpc.body.result).toEqual({ ok: true, value: { accepted: true, queued: true } })

  const rosterRes = await fetch(`${getHub().url}/api/bot-sessions`, {
    headers: { authorization: `Bearer ${botToken}` },
  })
  expect(await rosterRes.json()).toMatchObject({
    sessions: [{ shareId: 'muse-share', online: false, canSend: true, acceptsOfflinePrompts: true }],
  })
  const sendBody = { requestId: 'offline-bot-1', text: 'offline from bot' }
  const send = () => fetch(`${getHub().url}/api/bot-sessions/muse-share/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(sendBody),
  })
  expect((await send()).status).toBe(202)
  expect((await send()).status).toBe(202)
  expect(getHub().registry.pendingPrompts('muse-1').map(item => item.text)).toEqual([
    'offline from rpc',
    'offline from bot',
  ])

  await reconnectNode()
  await vi.waitFor(() => expect(queue.size).toBe(2))
  expect(queue.resolve(sharedSessionId!, { text: 'rpc handled', state: 'completed' }, 'offline-rpc-1')).toBe(true)
  await vi.waitFor(async () => {
    const pending = getHub().registry.pendingPrompts('muse-1')
    expect(pending.map(item => item.text)).toEqual(['offline from bot'])
  })
  const botPromptId = getHub().registry.pendingPrompts('muse-1')[0]!.promptId
  expect(queue.resolve(sharedSessionId!, { text: 'bot handled', state: 'completed' }, botPromptId)).toBe(true)
  await vi.waitFor(() => expect(getHub().registry.pendingPrompts('muse-1')).toEqual([]))
})

it('pushes queued prompts to a legacy Muse node after reconnect without node/pendingPrompts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-legacy-muse-'))
  cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }) })
  const sessionId = 'legacy-session'
  const received: string[] = []
  let wss: WebSocketServer | undefined

  const startNode = async (port: number): Promise<WebSocketServer> => {
    const server = new WebSocketServer({ host: '127.0.0.1', port })
    server.on('connection', socket => new AgentSideConnection(() => ({
      initialize: async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'muse-agent-acp', version: '0.0.1' },
        agentCapabilities: { loadSession: true },
      }),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId }),
      listSessions: async () => ({
        sessions: [{ sessionId, cwd: '/', title: 'Legacy Muse' }],
      }),
      loadSession: async () => ({}),
      prompt: async ({ prompt }) => {
        const text = prompt.find(block => block.type === 'text')?.text ?? ''
        received.push(text)
        return { stopReason: 'end_turn' }
      },
      cancel: async () => {},
    }), createWebSocketMessageStream(socket)))
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve)
      server.once('error', reject)
    })
    return server
  }
  const stopNode = async (): Promise<void> => {
    const server = wss
    wss = undefined
    if (!server) return
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    })
  }

  wss = await startNode(0)
  const nodePort = (wss.address() as { port: number }).port
  const config = resolveHubConfig({
    host: '127.0.0.1',
    port: 0,
    reconnectMinMs: 100,
    reconnectMaxMs: 200,
    webTokens: [{ id: 'web', token: 'web-secret' }],
    nodesFile: join(dir, 'nodes.json'),
    nodePromptOutboxFile: join(dir, 'prompts.json'),
    staticNodes: [{
      serverId: 'legacy-muse',
      displayName: 'Muse-竹子',
      url: `ws://127.0.0.1:${nodePort}`,
      token: '',
    }],
  })
  let hub = await startHubServer(config)
  cleanups.push(() => hub.close())
  cleanups.push(stopNode)
  await vi.waitFor(() => expect(hub.registry.getNodeInfo('legacy-muse')?.agentInfo?.name).toBe('muse-agent-acp'))

  await stopNode()
  await vi.waitFor(() => expect(hub.registry.getConnection('legacy-muse')).toBeUndefined())
  await hub.close()
  hub = await startHubServer(config)
  await vi.waitFor(() => expect(hub.registry.getNodeInfo('legacy-muse')?.status).not.toBe('online'))
  expect(hub.registry.getNodeInfo('legacy-muse')).toMatchObject({
    agentInfo: { name: 'muse-agent-acp' },
    acceptsOfflinePrompts: true,
  })

  const callRpc = async (method: string, payload: unknown, rpcId?: string) => {
    const res = await fetch(`${hub.url}/api/nodes/legacy-muse/rpc`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer web-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ method, payload, ...(rpcId ? { rpcId } : {}) }),
    })
    return { status: res.status, body: await res.json() }
  }

  const first = await callRpc('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'legacy queued one' }],
  }, 'legacy-prompt-1')
  const second = await callRpc('session.prompt', {
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'legacy queued two' }],
  }, 'legacy-prompt-2')
  expect(first.status).toBe(200)
  expect(second.status).toBe(200)
  expect(hub.registry.pendingPrompts('legacy-muse').map(item => item.text)).toEqual([
    'legacy queued one',
    'legacy queued two',
  ])

  wss = await startNode(nodePort)
  await vi.waitFor(() => expect(received).toEqual(['legacy queued one', 'legacy queued two']))
  await vi.waitFor(() => expect(hub.registry.pendingPrompts('legacy-muse')).toEqual([]))
})
