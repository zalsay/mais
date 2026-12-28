import { describe, expect, it } from 'vitest'
import type { HubSessionView } from '../src/types.js'
import { groupSessionsByTitle, orderServerIdsByNodes } from '../src/utils/sessionGroups.js'

function session(overrides: Partial<HubSessionView> = {}): HubSessionView {
  const id = overrides.sessionId ?? 'session-a'
  return {
    serverId: 'node-a',
    serverName: 'Agent A',
    sessionId: id,
    updatedAt: 1,
    running: false,
    blank: false,
    key: `node-a::${id}`,
    icon: 'code',
    category: 'DSH 会话',
    modelLabel: 'dsh-agent',
    summaryText: '',
    stepLabel: '就绪',
    statusCategory: 'idle',
    queue: [],
    jobs: [],
    todos: [],
    messages: [],
    hasMoreHistory: false,
    historyLoaded: true,
    ...overrides,
  }
}

describe('session title aggregation', () => {
  it('keeps the newest session as the visible member and retains every ID', () => {
    const grouped = groupSessionsByTitle([
      session({ sessionId: 'older', title: '鸭子固件', updatedAt: 10 }),
      session({ sessionId: 'newer', title: '鸭子固件', updatedAt: 20 }),
    ])

    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.primary.sessionId).toBe('newer')
    expect(grouped[0]?.sessions.map(item => item.sessionId)).toEqual(['newer', 'older'])
  })

  it('does not merge untitled sessions or sessions from another node/workspace', () => {
    const grouped = groupSessionsByTitle([
      session({ sessionId: 'untitled-a' }),
      session({ sessionId: 'untitled-b' }),
      session({ sessionId: 'other-cwd', title: '鸭子固件', cwd: '/tmp/other' }),
      session({ sessionId: 'same-cwd', title: '鸭子固件', cwd: '/tmp/project' }),
      session({ sessionId: 'other-node', serverId: 'node-b', title: '鸭子固件', cwd: '/tmp/project' }),
    ])

    expect(grouped).toHaveLength(5)
  })

  it('trims title whitespace without changing the displayed title', () => {
    const grouped = groupSessionsByTitle([
      session({ sessionId: 'a', title: '  鸭子固件  ', updatedAt: 10 }),
      session({ sessionId: 'b', title: '鸭子固件', updatedAt: 20 }),
    ])

    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.title).toBe('鸭子固件')
  })
})

describe('orderServerIdsByNodes', () => {
  it('keeps node list order even as concurrent sessions alternate in updatedAt order', () => {
    const nodes = ['node-a', 'node-b', 'node-c']
    const tick1 = groupSessionsByTitle([
      session({ serverId: 'node-b', sessionId: 'b1', updatedAt: 30 }),
      session({ serverId: 'node-a', sessionId: 'a1', updatedAt: 20 }),
      session({ serverId: 'node-c', sessionId: 'c1', updatedAt: 10 }),
    ]).map(group => group.serverId)
    const tick2 = groupSessionsByTitle([
      session({ serverId: 'node-a', sessionId: 'a1', updatedAt: 40 }),
      session({ serverId: 'node-c', sessionId: 'c1', updatedAt: 35 }),
      session({ serverId: 'node-b', sessionId: 'b1', updatedAt: 30 }),
    ]).map(group => group.serverId)

    expect(tick1).toEqual(['node-b', 'node-a', 'node-c'])
    expect(tick2).toEqual(['node-a', 'node-c', 'node-b'])
    expect(orderServerIdsByNodes(tick1, nodes)).toEqual(nodes)
    expect(orderServerIdsByNodes(tick2, nodes)).toEqual(nodes)
  })

  it('appends server IDs absent from the node list without duplicates', () => {
    expect(orderServerIdsByNodes(['gone-b', 'node-b', 'gone-a', 'gone-b'], ['node-b', 'node-a']))
      .toEqual(['node-b', 'gone-b', 'gone-a'])
  })
})
