import { describe, expect, it } from 'vitest'
import { PureAcpSessionStore } from '../src/pure-acp-session.js'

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
