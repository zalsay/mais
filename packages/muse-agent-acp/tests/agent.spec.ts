import { describe, expect, it } from 'vitest'
import type { AgentSideConnection, SessionNotification } from '@agentclientprotocol/sdk'
import { createMuseAcpAgent, promptBlocksToText, WakeQueue } from '@dsh-hub/muse-agent-acp'

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} }

function fakeConnection() {
  const updates: SessionNotification[] = []
  const connection = {
    sessionUpdate: async (notification: SessionNotification) => {
      updates.push(notification)
    },
    closed: new Promise<void>(() => {}),
  } as unknown as AgentSideConnection
  return { connection, updates }
}

function makeAgent(queue: WakeQueue, promptTimeoutMs = 5000) {
  const { connection, updates } = fakeConnection()
  const agent = createMuseAcpAgent({
    queue,
    nodeId: 'muse-main',
    displayName: '竹子 · Muse',
    logger: silentLogger,
    promptTimeoutMs,
  })(connection)
  return { agent, updates }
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
    expect(JSON.stringify(response)).not.toContain('_meta')
    expect(JSON.stringify(response)).not.toContain('dsh')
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

  it('rejects modes, config options and dsh extension methods', async () => {
    const { agent } = makeAgent(new WakeQueue())
    await expect(agent.setSessionMode({ sessionId: 's1', modeId: 'x' })).rejects.toThrow()
    await expect(
      agent.setSessionConfigOption({ sessionId: 's1', configId: 'x', value: 'y' }),
    ).rejects.toThrow()
    await expect(agent.extMethod('_dsh/whatever', {})).rejects.toThrow()
  })
})
