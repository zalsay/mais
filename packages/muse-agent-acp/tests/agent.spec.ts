import { describe, expect, it } from 'vitest'
import type { AgentSideConnection, SessionNotification } from '@agentclientprotocol/sdk'
import {
  createMuseAcpAgent,
  promptBlocksToText,
  type MuseAgentDeps,
} from '@dsh-hub/muse-agent-acp'
import type { A2aTask } from '@dsh-hub/muse-agent-acp'

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} }

interface ScriptedTask {
  task: A2aTask
  sequence: string[]
  replyText: string
  cancelled: boolean
}

class FakeA2a {
  readonly tasks = new Map<string, ScriptedTask>()
  private counter = 0
  nextSequence: string[] = ['completed']
  nextReply = 'ok'

  async sendMessage(text: string, contextId?: string): Promise<A2aTask> {
    this.counter += 1
    const id = `task-${this.counter}`
    const task: A2aTask = {
      id,
      contextId: contextId ?? `ctx-${this.counter}`,
      status: { state: 'submitted' },
      artifacts: [],
      history: [{ role: 'user', parts: [{ kind: 'text', text }] }],
    }
    this.tasks.set(id, { task, sequence: [...this.nextSequence], replyText: this.nextReply, cancelled: false })
    return task
  }

  async getTask(id: string): Promise<A2aTask> {
    const entry = this.tasks.get(id)
    if (!entry) throw new Error(`unknown task ${id}`)
    if (entry.cancelled) {
      entry.task = { ...entry.task, status: { state: 'canceled' } }
      return entry.task
    }
    const state = entry.sequence.shift() ?? entry.task.status.state
    const withMessage = state === 'completed' || state === 'input-required' || state === 'failed'
    entry.task = {
      ...entry.task,
      status: {
        state,
        message: withMessage
          ? { role: 'agent', parts: [{ kind: 'text', text: entry.replyText }] }
          : entry.task.status.message,
      },
      history: withMessage
        ? [...entry.task.history, { role: 'agent', parts: [{ kind: 'text', text: entry.replyText }] }]
        : entry.task.history,
    }
    return entry.task
  }

  async cancelTask(id: string): Promise<A2aTask> {
    const entry = this.tasks.get(id)
    if (!entry) throw new Error(`unknown task ${id}`)
    entry.cancelled = true
    entry.task = { ...entry.task, status: { state: 'canceled' } }
    return entry.task
  }

  async listTasks(): Promise<A2aTask[]> {
    return [...this.tasks.values()].map(entry => entry.task)
  }
}

function fakeConn(): { conn: AgentSideConnection; updates: SessionNotification[] } {
  const updates: SessionNotification[] = []
  const conn = {
    sessionUpdate: async (notification: SessionNotification) => {
      updates.push(notification)
    },
    closed: new Promise<void>(() => {}),
  }
  return { conn: conn as unknown as AgentSideConnection, updates }
}

function makeAgent(a2a: FakeA2a) {
  const deps: MuseAgentDeps = {
    a2a,
    nodeId: 'muse-test',
    displayName: '竹子 · Muse (test)',
    logger: silentLogger,
    pollIntervalMs: 5,
    promptTimeoutMs: 5000,
  }
  return createMuseAcpAgent(deps)
}

function chunkTexts(updates: SessionNotification[]): string[] {
  return updates
    .filter(u => u.update.sessionUpdate === 'agent_message_chunk')
    .map(u => (u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.type === 'text' ? u.update.content.text : ''))
}

describe('createMuseAcpAgent', () => {
  it('initializes as a pure ACP node (no _dsh meta)', async () => {
    const a2a = new FakeA2a()
    const { conn } = fakeConn()
    const agent = makeAgent(a2a)(conn)
    const res = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
    expect(res.agentInfo?.name).toBe('muse-agent-acp')
    expect(res.agentCapabilities?.loadSession).toBe(true)
    expect(res.agentCapabilities?._meta).toBeUndefined()
  })

  it('runs a prompt through the A2A task lifecycle and streams the reply', async () => {
    const a2a = new FakeA2a()
    a2a.nextSequence = ['working', 'completed']
    a2a.nextReply = 'done!'
    const { conn, updates } = fakeConn()
    const agent = makeAgent(a2a)(conn)
    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] })

    const res = await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'please do the thing' }] })
    expect(res.stopReason).toBe('end_turn')
    expect(chunkTexts(updates)).toContain('done!')

    const listed = await agent.listSessions({})
    expect(listed.sessions).toHaveLength(1)
    expect(listed.sessions[0]?.title).toBe('please do the thing')
  })

  it('returns end_turn with the question text for input-required tasks', async () => {
    const a2a = new FakeA2a()
    a2a.nextSequence = ['input-required']
    a2a.nextReply = 'which option do you want?'
    const { conn, updates } = fakeConn()
    const agent = makeAgent(a2a)(conn)
    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] })

    const res = await agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'pick one' }] })
    expect(res.stopReason).toBe('end_turn')
    expect(chunkTexts(updates)).toContain('which option do you want?')
  })

  it('rejects the prompt when the A2A task fails', async () => {
    const a2a = new FakeA2a()
    a2a.nextSequence = ['failed']
    a2a.nextReply = 'boom: it broke'
    const { conn } = fakeConn()
    const agent = makeAgent(a2a)(conn)
    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] })

    await expect(agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] }))
      .rejects.toThrow(/boom: it broke/)
  })

  it('settles cancelled when the client cancels mid-flight', async () => {
    const a2a = new FakeA2a()
    a2a.nextSequence = Array.from({ length: 100 }, () => 'working')
    const { conn } = fakeConn()
    const agent = makeAgent(a2a)(conn)
    const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] })

    const pending = agent.prompt({ sessionId, prompt: [{ type: 'text', text: 'long job' }] })
    await new Promise(resolve => setTimeout(resolve, 25))
    await agent.cancel({ sessionId })
    await expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' })
    const onlyTask = [...a2a.tasks.values()][0]
    expect(onlyTask?.cancelled).toBe(true)
  })

  it('rejects prompts for unknown sessions', async () => {
    const a2a = new FakeA2a()
    const { conn } = fakeConn()
    const agent = makeAgent(a2a)(conn)
    await expect(agent.prompt({ sessionId: 'no-such', prompt: [{ type: 'text', text: 'hi' }] }))
      .rejects.toThrow(/Unknown session/)
  })

  it('replays A2A history on loadSession from a second connection', async () => {
    const a2a = new FakeA2a()
    a2a.nextSequence = ['completed']
    a2a.nextReply = 'replay me'
    const factory = makeAgent(a2a)
    const first = fakeConn()
    const agent1 = factory(first.conn)
    const { sessionId } = await agent1.newSession({ cwd: '/tmp', mcpServers: [] })
    await agent1.prompt({ sessionId, prompt: [{ type: 'text', text: 'remember this' }] })

    const second = fakeConn()
    const agent2 = factory(second.conn)
    await agent2.loadSession({ sessionId, cwd: '/tmp', mcpServers: [] })
    const texts = second.updates.map(u => (u.update.content?.type === 'text' ? u.update.content.text : ''))
    expect(texts).toContain('remember this')
    expect(texts).toContain('replay me')
  })
})

describe('promptBlocksToText', () => {
  it('flattens text and degrades non-text blocks to notes', () => {
    const text = promptBlocksToText([
      { type: 'text', text: 'hello' },
      { type: 'resource_link', uri: 'file:///tmp/x', name: 'x' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ])
    expect(text).toContain('hello')
    expect(text).toContain('resource_link name=x uri=file:///tmp/x')
    expect(text).toContain('image omitted')
  })
})
