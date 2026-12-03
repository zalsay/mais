import { describe, expect, it } from 'vitest'
import type { HubSessionView } from '../src/types.js'
import { groupSessionsByTitle } from '../src/utils/sessionGroups.js'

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
