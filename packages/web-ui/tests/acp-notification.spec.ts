import { describe, expect, it } from 'vitest'
import { foldRawEventsToTimeline } from '../src/stores/hubStore.js'
import { applyAcpSessionUpdate } from '../src/utils/acpNotification.js'
import type { HubSessionView } from '../src/types.js'

function makeSession(): HubSessionView {
  return {
    key: 'muse-1::s1',
    serverId: 'muse-1',
    serverName: 'Muse-1',
    sessionId: 's1',
    updatedAt: 1000,
    running: false,
    blank: false,
    icon: 'code',
    category: 'ACP 会话',
    modelLabel: 'muse-agent-acp',
    summaryText: 'Session s1',
    stepLabel: '就绪',
    statusCategory: 'idle',
    queue: [],
    jobs: [],
    todos: [],
    messages: [],
    hasMoreHistory: false,
    historyLoaded: true,
  }
}

describe('applyAcpSessionUpdate', () => {
  it('streams agent text, thought chunks, tool calls, plan todos, and title updates', () => {
    let session = makeSession()

    session = applyAcpSessionUpdate(session, {
      sessionId: 's1',
      update: { sessionUpdate: 'session_info_update', title: '查天气' },
    }, 2000)
    expect(session.title).toBe('查天气')

    session = applyAcpSessionUpdate(session, {
      sessionId: 's1',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中…' } },
    }, 2001)
    session = applyAcpSessionUpdate(session, {
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'weather', status: 'in_progress', rawInput: { city: 'Shanghai' } },
    }, 2002)
    session = applyAcpSessionUpdate(session, {
      sessionId: 's1',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '22C Sunny' } }],
      },
    }, 2003)
    session = applyAcpSessionUpdate(session, {
      sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '今天上海 ' } },
    }, 2004)
    session = applyAcpSessionUpdate(session, {
      sessionId: 's1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '22°C 晴。' } },
    }, 2005)
    session = applyAcpSessionUpdate(session, {
      sessionId: 's1',
      update: {
        sessionUpdate: 'plan',
        entries: [{ content: '汇报天气', priority: 'medium', status: 'completed' }],
      },
    }, 2006)

    expect(session.running).toBe(true)
    expect(session.statusCategory).toBe('running')
    expect(session.messages).toHaveLength(1)
    expect(session.messages[0]).toMatchObject({
      role: 'assistant',
      reasoning: '思考中…',
      text: '今天上海 22°C 晴。',
      isStreaming: true,
      toolCalls: [{ callId: 'c1', name: 'weather', status: 'completed', output: '22C Sunny' }],
    })
    expect(session.todos).toEqual([{ content: '汇报天气', status: 'completed' }])
    expect(session.summaryText).toBe('今天上海 22°C 晴。')
  })
})


it('uses ACP message boundaries for live and reloaded replies, without splitting chunks of one reply', () => {
  const chunks = [
    { messageId: 'm1', text: '收到了' },
    { messageId: 'm2', text: '进度' },
    { messageId: 'm2', text: '已更新' },
    { messageId: 'm3', text: '结果已完成' },
  ]
  const live = chunks.reduce((session, { messageId, text }, index) => applyAcpSessionUpdate(session, {
    sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
  }, 2000 + index), makeSession())
  expect(live.running).toBe(true)
  expect(live.messages.map(({ text, isStreaming }) => [text, isStreaming])).toEqual([
    ['收到了', false], ['进度已更新', false], ['结果已完成', true],
  ])
  const replay = foldRawEventsToTimeline(chunks.map(({ messageId, text }, index) => ({
    event: { seq: index + 1, time: 2000 + index, type: 'assistant/chunk', data: { messageId, chunk: { type: 'text-delta', text } } },
  })), false)
  expect(replay.messages.map(({ text, isStreaming }) => [text, isStreaming])).toEqual([
    ['收到了', false], ['进度已更新', false], ['结果已完成', false],
  ])
})

it('updates session models and modelLabel on ACP config_option_update notifications', () => {
  const updated = applyAcpSessionUpdate(makeSession(), {
    sessionId: 's1',
    update: {
      sessionUpdate: 'config_option_update',
      configOptions: [
        {
          type: 'select',
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'pro',
          options: [
            { value: 'flash', name: 'Flash' },
            { value: 'pro', name: 'Pro' },
          ],
        },
        {
          type: 'select',
          id: 'thought_level',
          name: 'Thought',
          category: 'thought_level',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
          ],
        },
      ],
    },
  } as never, 3000)

  expect(updated.modelLabel).toBe('pro')
  expect(updated.models).toEqual({
    routable: true,
    current: { provider: 'acp', model: 'pro', reasoningEffort: 'medium' },
    groups: [{
      id: 'acp',
      name: 'Muse-1',
      models: [
        {
          id: 'flash',
          name: 'Flash',
          reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] },
        },
        {
          id: 'pro',
          name: 'Pro',
          reasoning: { defaultEffort: 'medium', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] },
        },
      ],
    }],
  })
})
