import { describe, expect, it, vi } from 'vitest'
import { Coordinator, type CoordinatorMain, type CoordinatorTools, type CoordinatorWorker } from '../src/coordinator.js'

function setup() {
  const mainIds: string[] = []
  const workerIds: string[] = []
  const newWorker = vi.fn(async () => 'child-1')
  const worker: CoordinatorWorker = {
    newSession: newWorker,
    prompt: async (id, task) => { workerIds.push(id); return `${task}:result` },
  }
  const openMain = vi.fn(async (_owner: string, tools: CoordinatorTools): Promise<CoordinatorMain> => ({
    sessionId: 'main-1',
    prompt: async (id, text, emit) => {
      mainIds.push(id)
      const result = await tools.delegate({ serverId: 'worker', task: text })
      emit(result.text)
    },
    isAlive: () => true,
    close: vi.fn(),
  }))
  const coordinator = new Coordinator({ worker: id => id === 'worker' ? worker : undefined, openMain })
  return { coordinator, mainIds, workerIds, newWorker, openMain, worker }
}

describe('coordinator conversation', () => {
  it('routes the next coordinator turn to the newly bound main session', async () => {
    let boundSession = 'main-original'
    const close = vi.fn()
    const prompt = vi.fn<CoordinatorMain['prompt']>().mockResolvedValue(undefined)
    const coordinator = new Coordinator({
      worker: () => undefined,
      mainSessionForOwner: () => boundSession,
      openMain: async () => ({ sessionId: boundSession, prompt, close, isAlive: () => true }),
    })
    try {
      await coordinator.run('alice', 'first', () => {})
      boundSession = 'main-rotated'
      expect(coordinator.status('alice').main).toEqual({ sessionId: boundSession, connected: false })
      await coordinator.run('alice', 'after rotation', () => {})
      expect(prompt.mock.calls.map(call => call[0])).toEqual(['main-original', 'main-rotated'])
      expect(close).toHaveBeenCalledTimes(1)
    } finally { await coordinator.close() }
  })

  it('keeps the same main and remote child IDs on a follow-up', async () => {
    const { coordinator, mainIds, workerIds, newWorker, openMain } = setup()
    const events: unknown[] = []
    await coordinator.run('alice', 'first', event => events.push(event))
    await coordinator.run('alice', 'follow-up', event => events.push(event))
    expect(openMain).toHaveBeenCalledTimes(1)
    expect(newWorker).toHaveBeenCalledTimes(1)
    expect(mainIds).toEqual(['main-1', 'main-1'])
    expect(workerIds).toEqual(['child-1', 'child-1'])
    expect(events).toContainEqual({ type: 'text', text: 'follow-up:result' })
  })

  it('does not share children between owners and rejects stale child handles', async () => {
    const { coordinator, newWorker, openMain } = setup()
    await coordinator.run('alice', 'first', () => {})
    await coordinator.run('bob', 'first', () => {})
    expect(openMain).toHaveBeenCalledTimes(2)
    expect(newWorker).toHaveBeenCalledTimes(2)
    await expect(openMain.mock.calls[1]![1].delegate({ serverId: 'worker', task: 'outside turn' })).rejects.toThrow(/active/)
  })

  it('uses a single main session across two workers and retains each worker’s own child', async () => {
    const ids: string[] = []
    const starts: string[] = []
    const coordinator = new Coordinator({
      worker: id => ({ newSession: async () => { starts.push(id); return `child-${id}` }, prompt: async session => session }),
      openMain: async (_owner, tools) => ({
        sessionId: 'main-shared', isAlive: () => true, close: () => {},
        async prompt(id, text, emit) {
          ids.push(id)
          emit((await tools.delegate({ serverId: text, task: 'test' })).text)
        },
      }),
    })
    const replies: unknown[] = []
    for (const worker of ['a', 'b', 'a']) await coordinator.run('alice', worker, event => {
      if (event.type === 'text') replies.push(event.text)
    })
    expect(ids).toEqual(['main-shared', 'main-shared', 'main-shared'])
    expect(starts).toEqual(['a', 'b'])
    expect(replies).toEqual(['child-a', 'child-b', 'child-a'])
  })

  it('reports lost main context and never starts a replacement automatically', async () => {
    const { coordinator, openMain } = setup()
    const first = await coordinator.run('alice', 'first', () => {})
    expect(first).toBeUndefined()
    vi.spyOn(await openMain.mock.results[0]!.value, 'isAlive').mockReturnValue(false)
    await expect(coordinator.run('alice', 'next', () => {})).rejects.toThrow(/主 Agent 会话/)
    expect(openMain).toHaveBeenCalledTimes(1)
  })

  it('does not dispatch arbitrary targets or replace a lost child with a fresh session', async () => {
    const { coordinator, newWorker, worker } = setup()
    await coordinator.run('alice', 'first', () => {})
    vi.spyOn(worker, 'prompt').mockRejectedValueOnce(new Error('Session not found'))
    await expect(coordinator.run('alice', 'next', () => {})).rejects.toThrow('Session not found')
    expect(newWorker).toHaveBeenCalledTimes(1)
  })
})

it('enforces configured Mais delegation limits without changing the shared-session model', async () => {
  let attempted = 0
  const coordinator = new Coordinator({
    policy: { maxDelegationsPerTurn: 1, maxChildren: 1, memory: false },
    worker: () => ({ newSession: async () => `child-${++attempted}`, prompt: async () => 'ok' }),
    openMain: async (_owner, tools) => ({
      sessionId: 'main', isAlive: () => true, close: () => {},
      async prompt() {
        expect(() => tools.remember({ key: 'project', value: 'Mais' })).toThrow(/策略/)
        await tools.delegate({ serverId: 'worker', task: 'first' })
        await expect(tools.delegate({ serverId: 'worker', task: 'second', thread: 'independent' })).rejects.toThrow(/limit|上限/)
      },
    }),
  })
  await coordinator.run('alice', 'limits', () => {})
  expect(attempted).toBe(1)
  await coordinator.close()
})
