import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSideConnection, type Agent, type SessionConfigOption } from '@agentclientprotocol/sdk'
import { createWebSocketMessageStream, type HubDownlinkEvent } from '@dsh-hub/protocol'
import { WebSocketServer } from 'ws'
import { resolveHubConfig, startHubServer } from '../src/index.js'
import { buildPureAcpModelsSnapshot, PureAcpSessionStore } from '../src/pure-acp-session.js'

describe('PureAcpSessionStore proactive (node-pushed) messages', () => {
  it('journals an agent message chunk that arrives outside any prompt turn', () => {
    const store = new PureAcpSessionStore()
    const captured = store.recordNotification({
      sessionId: 'proactive-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '主动消息内容' },
      },
    } as never)
    expect(captured).toBe(false)

    const history = store.getHistory('proactive-session')
    expect(history.events).toHaveLength(1)
    expect(history.events[0]!.event.type).toBe('assistant/chunk')
    expect(history.events[0]!.event.data['chunk']).toEqual({
      type: 'text-delta',
      text: '主动消息内容',
    })
  })

  it('lists sessions known only from pushed updates, with their titles', () => {
    const store = new PureAcpSessionStore()
    store.recordNotification({
      sessionId: 'proactive-session',
      update: {
        sessionUpdate: 'session_info_update',
        title: '主动消息',
      },
    } as never)
    store.recordNotification({
      sessionId: 'proactive-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      },
    } as never)

    const known = store.listKnownSessions()
    expect(known).toHaveLength(1)
    expect(known[0]).toMatchObject({ sessionId: 'proactive-session', title: '主动消息' })
    expect(store.getTitle('proactive-session')).toBe('主动消息')
  })
})

describe('Pure ACP model & thought_level configOptions', () => {
  it('builds SessionModelsSnapshot from grouped/flat ACP configOptions and handles missing thought_level', () => {
    const grouped: SessionConfigOption[] = [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'claude-sonnet',
        options: [
          {
            group: 'anthropic',
            name: 'Anthropic',
            options: [{ value: 'claude-sonnet', name: 'Claude Sonnet', description: 'Balanced' }],
          },
          {
            group: 'openai',
            name: 'OpenAI',
            options: [{ value: 'gpt-5', name: 'GPT-5' }],
          },
        ],
      },
      {
        type: 'select',
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    expect(buildPureAcpModelsSnapshot(grouped)).toEqual({
      routable: true,
      current: { provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: 'medium' },
      groups: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          models: [{
            id: 'claude-sonnet',
            name: 'Claude Sonnet',
            description: 'Balanced',
            reasoning: {
              defaultEffort: 'medium',
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'medium', name: 'Medium' },
                { id: 'high', name: 'High' },
              ],
            },
          }],
        },
        {
          id: 'openai',
          name: 'OpenAI',
          models: [{
            id: 'gpt-5',
            name: 'GPT-5',
            reasoning: {
              defaultEffort: 'medium',
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'medium', name: 'Medium' },
                { id: 'high', name: 'High' },
              ],
            },
          }],
        },
      ],
    })

    const flatNoThought: SessionConfigOption[] = [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'm1',
        options: [{ value: 'm1', name: 'Model One' }],
      },
    ]

    expect(buildPureAcpModelsSnapshot(flatNoThought, 'Codex ACP')).toEqual({
      routable: true,
      current: { provider: 'acp', model: 'm1' },
      groups: [{
        id: 'acp',
        name: 'Codex ACP',
        models: [{
          id: 'm1',
          name: 'Model One',
          reasoning: { efforts: [] },
        }],
      }],
    })

    const store = new PureAcpSessionStore()
    store.recordNotification({
      sessionId: 's1',
      update: { sessionUpdate: 'config_option_update', configOptions: flatNoThought },
    } as never)
    expect(store.getModelsSnapshot('s1', 'Codex ACP')?.current).toEqual({ provider: 'acp', model: 'm1' })
  })

  const cleanups: Array<() => Promise<unknown>> = []

  afterEach(async () => {
    for (const stop of cleanups.splice(0).reverse()) await stop()
  })

  it('supports session.models, session.selectModel, deduplicated loadSession, and config_option_update over Pure ACP WebSocket', async () => {
    let exposeModels = true
    let loadCount = 0
    let activeModel = 'flash'
    let activeThought = 'high'
    let connectionRef: AgentSideConnection | undefined

    const makeOptions = (): SessionConfigOption[] => {
      if (!exposeModels) return []
      const thoughtOptions = activeModel === 'pro'
        ? [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'XHigh' },
          ]
        : [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ]
      if (!thoughtOptions.some(o => o.value === activeThought)) activeThought = 'high'
      return [
        {
          type: 'select',
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: activeModel,
          options: [
            { value: 'flash', name: 'Flash' },
            { value: 'pro', name: 'Pro' },
          ],
        },
        {
          type: 'select',
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level',
          currentValue: activeThought,
          options: thoughtOptions,
        },
      ]
    }

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => new Promise<void>(resolve => {
      for (const s of wss.clients) s.terminate()
      wss.close(() => resolve())
    }))

    wss.on('connection', socket => {
      connectionRef = new AgentSideConnection((): Agent => ({
        initialize: async () => ({
          protocolVersion: 1,
          agentInfo: { name: 'codex-acp', version: '1.0.0' },
          agentCapabilities: { loadSession: true },
        }),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: 'acp-created', configOptions: makeOptions() }),
        listSessions: async () => ({
          sessions: [{ sessionId: 'acp-1', cwd: '/repo', title: 'Existing Session' }],
        }),
        loadSession: async () => {
          loadCount += 1
          await new Promise(resolve => setTimeout(resolve, 20))
          return { configOptions: makeOptions() }
        },
        setSessionConfigOption: async ({ configId, value }) => {
          if (configId === 'model' && typeof value === 'string') activeModel = value
          if (configId === 'thought_level' && typeof value === 'string') activeThought = value
          return { configOptions: makeOptions() }
        },
        prompt: async () => ({ stopReason: 'end_turn' }),
        cancel: async () => {},
      }), createWebSocketMessageStream(socket))
    })

    await new Promise(resolve => wss.once('listening', resolve))
    const address = wss.address() as { port: number }
    const hub = await startHubServer(resolveHubConfig({
      host: '127.0.0.1',
      port: 0,
      webTokens: [{ id: 'web', token: 'web-secret' }],
      staticNodes: [{ serverId: 'acp-node', displayName: 'Codex', url: `ws://127.0.0.1:${address.port}`, token: '' }],
    }))
    cleanups.push(() => hub.close())

    await vi.waitFor(() => expect(hub.registry.getConnection('acp-node')?.isDshNode).toBe(false))
    const events: HubDownlinkEvent[] = []
    const unsub = hub.registry.subscribe(ev => events.push(ev))
    cleanups.push(async () => unsub())

    const callRpc = async <T = unknown>(method: string, payload: unknown = {}) => {
      const res = await fetch(`${hub.url}/api/nodes/acp-node/rpc`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer web-secret',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ method, payload }),
      })
      return await res.json() as {
        result: { ok: boolean; value?: T; error?: { code: string; message: string } }
      }
    }

    // 1. Concurrent session.history + session.models deduplicates loadSession to 1 call
    const [histRes, modelsRes] = await Promise.all([
      callRpc('session.history', { sessionId: 'acp-1', maxMessages: 50 }),
      callRpc<{ current: { provider: string; model: string; reasoningEffort?: string }; groups: Array<{ models: Array<{ id: string; reasoning: { efforts: Array<{ id: string }> } }> }> }>('session.models', { sessionId: 'acp-1' }),
    ])
    expect(histRes.result.ok).toBe(true)
    expect(loadCount).toBe(1)
    expect(modelsRes.result.ok).toBe(true)
    expect(modelsRes.result.value?.current).toEqual({
      provider: 'acp',
      model: 'flash',
      reasoningEffort: 'high',
    })
    expect(modelsRes.result.value?.groups[0]?.models[0]?.reasoning.efforts.map(e => e.id)).toEqual(['low', 'high'])

    // 2. session.selectModel updates model and returns updated thought_level efforts + emits modelSelection projection
    const switched = await callRpc<{
      current: { provider: string; model: string; reasoningEffort?: string }
      models: { groups: Array<{ models: Array<{ reasoning: { efforts: Array<{ id: string }> } }> }> }
    }>('session.selectModel', {
      sessionId: 'acp-1',
      provider: 'acp',
      model: 'pro',
      reasoningEffort: 'xhigh',
    })
    expect(switched.result.ok).toBe(true)
    expect(switched.result.value?.current).toEqual({
      provider: 'acp',
      model: 'pro',
      reasoningEffort: 'xhigh',
    })
    expect(switched.result.value?.models.groups[0]?.models[0]?.reasoning.efforts.map(e => e.id)).toEqual([
      'low', 'medium', 'high', 'xhigh',
    ])
    expect(events.some(ev =>
      ev.channel === 'mux'
      && ev.frame['type'] === 'session/projection'
      && ev.frame['sessionId'] === 'acp-1'
      && ev.frame['key'] === 'modelSelection',
    )).toBe(true)

    // 3. Agent-pushed config_option_update updates cached snapshot
    activeThought = 'low'
    await connectionRef!.sessionUpdate({
      sessionId: 'acp-1',
      update: { sessionUpdate: 'config_option_update', configOptions: makeOptions() },
    })
    await vi.waitFor(async () => {
      const latestModels = await callRpc<{ current: { provider: string; model: string; reasoningEffort?: string } }>(
        'session.models',
        { sessionId: 'acp-1' },
      )
      expect(latestModels.result.value?.current.reasoningEffort).toBe('low')
    })

    // 4. Agent without model configOptions returns not-supported
    exposeModels = false
    const unsupported = await callRpc('session.models', { sessionId: 'acp-no-models' })
    expect(unsupported.result).toEqual({
      ok: false,
      error: { code: 'not-supported', message: 'Pure ACP node does not expose model configOptions' },
    })
  })
})
