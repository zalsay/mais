import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSideConnection, SessionNotification } from '@agentclientprotocol/sdk'
import { createMuseAcpAgent, promptBlocksToText, WakeQueue } from '@dsh-hub/muse-agent-acp'

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} }

function fakeConnection(
  respond?: (method: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  const updates: SessionNotification[] = []
  const requests: Array<{ method: string; params: Record<string, unknown> }> = []
  let closeFn!: () => void
  const closed = new Promise<void>(resolve => {
    closeFn = resolve
  })
  const connection = {
    sessionUpdate: async (notification: SessionNotification) => {
      updates.push(notification)
    },
    request: async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params })
      return respond ? respond(method, params) : {}
    },
    closed,
  } as unknown as AgentSideConnection
  return { connection, updates, requests, close: () => closeFn() }
}

function makeAgent(queue: WakeQueue, promptTimeoutMs = 5000) {
  const { connection, updates, requests } = fakeConnection()
  const agent = createMuseAcpAgent({
    queue,
    nodeId: 'muse-main',
    displayName: '竹子 · Muse',
    logger: silentLogger,
    promptTimeoutMs,
  })(connection)
  return { agent, updates, requests }
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 10))

async function newSession(agent: ReturnType<typeof makeAgent>['agent']): Promise<string> {
  const { sessionId } = await agent.newSession({ cwd: '', mcpServers: [] })
  return sessionId
}

describe('promptBlocksToText', () => {
  it('flattens text blocks and placeholders for other block types', () => {
    expect(
      promptBlocksToText([
        { type: 'text', text: 'hello' },
        { type: 'image', data: 'x', mimeType: 'image/png' },
      ]),
    ).toContain('hello')
    expect(promptBlocksToText([{ type: 'image', data: 'x', mimeType: 'image/png' }])).toContain(
      '[image omitted',
    )
  })
})

describe('MuseAgent', () => {
  it('declares pure ACP capabilities with no dsh meta', async () => {
    const { agent } = makeAgent(new WakeQueue())
    const response = await agent.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
    })
    expect(response.agentInfo?.name).toBe('muse-agent-acp')
    expect(response.agentCapabilities?.loadSession).toBe(true)
    expect(response.agentCapabilities?.promptCapabilities?.image).toBe(false)
    expect(response.agentCapabilities?._meta?.['maisPromptOutbox']).toEqual({ version: 1 })
    expect(JSON.stringify(response)).not.toContain('"dsh"')
  })

  it('streams the wake-queue resolution back as agent chunks and ends the turn', async () => {
    const queue = new WakeQueue()
    const { agent, updates } = makeAgent(queue)
    const sessionId = await newSession(agent)
    const prompted = agent.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'say hi' }],
    })
    await tick()
    expect(queue.listPending().map(item => item.text)).toEqual(['say hi'])
    queue.resolve(sessionId, { text: 'hi there', state: 'completed' })
    await expect(prompted).resolves.toEqual({ stopReason: 'end_turn' })
    const chunk = updates.find(u => u.update.sessionUpdate === 'agent_message_chunk')
    expect(chunk?.update).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hi there' },
    })
  })

  it('surfaces a failed resolution as an internal error', async () => {
    const queue = new WakeQueue()
    const { agent } = makeAgent(queue)
    const sessionId = await newSession(agent)
    const prompted = agent.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'boom' }],
    })
    const assertion = expect(prompted).rejects.toThrow('it broke')
    await tick()
    queue.resolve(sessionId, { text: 'it broke', state: 'failed' })
    await assertion
  })

  it('returns cancelled when the session is cancelled mid-prompt', async () => {
    const queue = new WakeQueue()
    const { agent } = makeAgent(queue)
    const sessionId = await newSession(agent)
    const prompted = agent.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'long task' }],
    })
    await tick()
    await agent.cancel({ sessionId })
    await expect(prompted).resolves.toEqual({ stopReason: 'cancelled' })
    expect(queue.size).toBe(0)
  })

  it('rejects prompts for unknown sessions and empty prompts', async () => {
    const queue = new WakeQueue()
    const { agent } = makeAgent(queue)
    await expect(
      agent.prompt({ sessionId: 'nope', prompt: [{ type: 'text', text: 'hi' }] }),
    ).rejects.toThrow('Unknown session')
    const sessionId = await newSession(agent)
    await expect(
      agent.prompt({ sessionId, prompt: [{ type: 'text', text: '   ' }] }),
    ).rejects.toThrow('no supported content blocks')
    expect(queue.size).toBe(0)
  })

  it('times out a prompt nobody resolves', async () => {
    const queue = new WakeQueue()
    const { agent } = makeAgent(queue, 50)
    const sessionId = await newSession(agent)
    await expect(
      agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'anyone?' }] }),
    ).rejects.toThrow('did not settle')
    expect(queue.size).toBe(0)
  })

  it('lists transcript sessions after the agent is recreated from persisted queue state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muse-agent-session-list-'))
    const stateFile = join(dir, 'wake-state.json')
    try {
      const firstQueue = new WakeQueue(1000, stateFile)
      const first = makeAgent(firstQueue)
      const sessionId = await newSession(first.agent)
      const prompted = first.agent.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'persist this session' }],
      })
      await tick()
      expect(firstQueue.resolve(sessionId, { text: 'persisted reply', state: 'completed' })).toBe(true)
      await prompted

      const second = makeAgent(new WakeQueue(1000, stateFile))
      const listed = await second.agent.listSessions!({})
      expect(listed.sessions.map(session => session.sessionId)).toEqual([sessionId])

      await second.agent.loadSession!({ sessionId, cwd: process.cwd(), mcpServers: [] })
      expect(second.updates.map(({ update }) => update)).toMatchObject([
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'persist this session' } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'persisted reply' } },
      ])

      await second.agent.closeSession!({ sessionId })
      expect((await second.agent.listSessions!({})).sessions).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('replays the transcript on loadSession; unknown sessions replay nothing', async () => {
    const queue = new WakeQueue()
    const { agent, updates } = makeAgent(queue)
    const sessionId = await newSession(agent)
    const prompted = agent.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'q' }],
    })
    await tick()
    queue.resolve(sessionId, { text: 'a', state: 'completed' })
    await prompted
    updates.length = 0

    await agent.loadSession({ sessionId, cwd: '', mcpServers: [] })
    expect(updates.map(u => u.update.sessionUpdate)).toEqual([
      'user_message_chunk',
      'agent_message_chunk',
    ])
    updates.length = 0
    await agent.loadSession({ sessionId: 'fresh', cwd: '', mcpServers: [] })
    expect(updates).toEqual([])
  })

  it('keeps a queued prompt across a disconnect and delivers the reply on the next connection', async () => {
    const queue = new WakeQueue()
    const factory = createMuseAcpAgent({
      queue,
      nodeId: 'muse-main',
      displayName: '竹子 · Muse',
      logger: silentLogger,
      promptTimeoutMs: 5000,
    })
    const a = fakeConnection()
    const agentA = factory(a.connection)
    const sessionId = await newSession(agentA)
    const prompted = agentA.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'long task' }],
    })
    await tick()
    expect(queue.size).toBe(1)

    // The tunnel drops mid-task: the prompt must NOT be cancelled.
    a.close()
    await tick()
    expect(queue.size).toBe(1)

    // The agent finishes while no connection is live: the reply buffers.
    queue.resolve(sessionId, { text: 'done anyway', state: 'completed' })
    await expect(prompted).resolves.toEqual({ stopReason: 'end_turn' })

    // On the next connection the buffered reply is flushed out.
    const b = fakeConnection()
    const agentB = factory(b.connection)
    await agentB.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await tick()
    const chunk = b.updates.find(u => u.update.sessionUpdate === 'agent_message_chunk')
    expect(chunk?.update).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'done anyway' },
    })
  })

  it('deduplicates re-sent prompts by promptId instead of by text', async () => {
    const queue = new WakeQueue()
    const { agent } = makeAgent(queue)
    const sessionId = await newSession(agent)
    const prompt = (promptId: string, text = 'same') => agent.prompt({
      sessionId,
      prompt: [{ type: 'text', text }],
      _meta: { maisPromptOutbox: { promptId } },
    })
    const first = prompt('p1')
    await tick()
    const second = prompt('p1')
    await tick()
    expect(queue.size).toBe(1)
    await expect(prompt('p2')).rejects.toThrow('already has a prompt in flight')
    queue.resolve(sessionId, { text: 'once', state: 'completed' }, 'p1')
    await expect(first).resolves.toEqual({ stopReason: 'end_turn' })
    await expect(second).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it('pulls pending prompts after initialize, dedupes by promptId, and acknowledges completion', async () => {
    const queue = new WakeQueue()
    const pulled = [
      { promptId: 'p1', sessionId: 's1', text: 'hello' },
      { promptId: 'p1', sessionId: 's1', text: 'hello' },
    ]
    const conn = fakeConnection(async method => {
      if (method === 'node/pendingPrompts') return { prompts: pulled }
      return { ok: true }
    })
    const agent = createMuseAcpAgent({
      queue,
      nodeId: 'muse-main',
      displayName: '竹子 · Muse',
      logger: silentLogger,
      promptTimeoutMs: 5000,
    })(conn.connection)
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await tick()
    expect(conn.requests.some(item => item.method === 'node/pendingPrompts')).toBe(true)
    expect(queue.size).toBe(1)
    expect(queue.listPending().map(item => item.id)).toEqual(['p1'])

    expect(queue.resolve('s1', { text: 'done', state: 'completed' }, 'p1')).toBe(true)
    await tick()
    expect(conn.requests).toContainEqual({
      method: 'node/ackPrompt',
      params: { promptId: 'p1', status: 'completed' },
    })
  })

  it('queues same-text prompts with different promptIds and acknowledges each in order', async () => {
    const queue = new WakeQueue()
    const pulled = [
      { promptId: 'p1', sessionId: 's1', text: 'same text' },
      { promptId: 'p2', sessionId: 's1', text: 'same text' },
    ]
    const conn = fakeConnection(async method => {
      if (method === 'node/pendingPrompts') return { prompts: pulled }
      return { ok: true }
    })
    const agent = createMuseAcpAgent({
      queue,
      nodeId: 'muse-main',
      displayName: '竹子 · Muse',
      logger: silentLogger,
      promptTimeoutMs: 5000,
    })(conn.connection)
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await tick()
    expect(queue.size).toBe(2)
    expect(queue.listPending().map(item => item.id)).toEqual(['p1'])

    expect(queue.resolve('s1', { text: 'one', state: 'completed' }, 'p1')).toBe(true)
    await tick()
    expect(queue.listPending().map(item => item.id)).toEqual(['p2'])
    expect(queue.resolve('s1', { text: 'two', state: 'completed' }, 'p2')).toBe(true)
    await tick()
    expect(conn.requests.filter(item => item.method === 'node/ackPrompt').map(item => item.params))
      .toEqual([
        { promptId: 'p1', status: 'completed' },
        { promptId: 'p2', status: 'completed' },
      ])
  })

  it('does not enqueue an in-flight prompt twice after a reconnect pull', async () => {
    const queue = new WakeQueue()
    const factory = createMuseAcpAgent({
      queue,
      nodeId: 'muse-main',
      displayName: '竹子 · Muse',
      logger: silentLogger,
      promptTimeoutMs: 5000,
    })
    const pulled = [{ promptId: 'p1', sessionId: 's1', text: 'long task' }]
    const first = fakeConnection(async method => {
      if (method === 'node/pendingPrompts') return { prompts: pulled }
      return { ok: true }
    })
    const agentA = factory(first.connection)
    await agentA.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await tick()
    expect(queue.size).toBe(1)
    first.close()
    await tick()

    const second = fakeConnection(async method => {
      if (method === 'node/pendingPrompts') return { prompts: pulled }
      return { ok: true }
    })
    const agentB = factory(second.connection)
    await agentB.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await tick()
    expect(queue.size).toBe(1)
    expect(queue.resolve('s1', { text: 'finished', state: 'completed' }, 'p1')).toBe(true)
    await tick()
    expect(second.requests).toContainEqual({
      method: 'node/ackPrompt',
      params: { promptId: 'p1', status: 'completed' },
    })
  })

  it('re-acknowledges a completed prompt after reconnect without running it again', async () => {
    const queue = new WakeQueue()
    const factory = createMuseAcpAgent({
      queue,
      nodeId: 'muse-main',
      displayName: '竹子 · Muse',
      logger: silentLogger,
      promptTimeoutMs: 5000,
    })
    const pulled = [{ promptId: 'p1', sessionId: 's1', text: 'already done' }]
    const first = fakeConnection(async method => {
      if (method === 'node/pendingPrompts') return { prompts: pulled }
      return { ok: true }
    })
    const agentA = factory(first.connection)
    await agentA.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await tick()
    expect(queue.resolve('s1', { text: 'done', state: 'completed' }, 'p1')).toBe(true)
    await tick()
    first.close()
    await tick()

    const second = fakeConnection(async method => {
      if (method === 'node/pendingPrompts') return { prompts: pulled }
      return { ok: true }
    })
    const agentB = factory(second.connection)
    await agentB.initialize({ protocolVersion: 1, clientCapabilities: {} })
    await tick()
    expect(queue.size).toBe(0)
    expect(queue.listPending()).toEqual([])
    expect(second.requests).toContainEqual({
      method: 'node/ackPrompt',
      params: { promptId: 'p1', status: 'completed' },
    })
  })

  it('rejects modes, config options and dsh extension methods', async () => {
    const { agent } = makeAgent(new WakeQueue())
    await expect(agent.setSessionMode({ sessionId: 's1', modeId: 'x' })).rejects.toThrow()
    await expect(
      agent.setSessionConfigOption({ sessionId: 's1', configId: 'x', value: 'y' }),
    ).rejects.toThrow()
    await expect(agent.extMethod('_dsh/whatever', {})).rejects.toThrow()
  })
})
