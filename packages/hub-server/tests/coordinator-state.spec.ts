import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CoordinatorJournal } from '../src/coordinator-journal.js'
import { Coordinator, CoordinatorContextError, type CoordinatorTools } from '../src/coordinator.js'

it('reattaches both original sessions across restart and does not replay or replace lost context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-coordinator-state-'))
  const db = join(dir, 'journal.sqlite')
  let journal: CoordinatorJournal | undefined
  const createChild = vi.fn(async () => 'child-original')
  const attach = vi.fn(async (_sessionId: string) => {})
  const prompts: string[] = []
  const main = vi.fn(async (_owner: string, tools: CoordinatorTools, _signal: AbortSignal, restore?: string) => ({
    sessionId: restore ?? 'main-original', isAlive: () => true, close: () => {},
    async prompt(_id: string, text: string) { await tools.delegate({ serverId: 'test', task: text }) },
  }))
  function start(journal: CoordinatorJournal) {
    return new Coordinator({ journal, openMain: main, worker: id => id === 'test' ? {
      newSession: createChild, attachSession: attach,
      async prompt(sessionId, text) { prompts.push(`${sessionId}:${text}`); return 'result' },
    } : undefined })
  }
  try {
    journal = await CoordinatorJournal.open(db)
    const first = start(journal)
    await first.start('alice', 'first', () => {}, undefined, 'turn-1')
    await first.close()
    journal.close()
    journal = await CoordinatorJournal.open(db)
    const second = start(journal)
    expect(() => second.start('alice', 'first', () => {}, undefined, 'turn-1')).toThrow(/请求 ID/)
    await second.start('alice', 'next', () => {}, undefined, 'turn-2')
    expect(main.mock.calls[1]?.[3]).toBe('main-original')
    expect(attach.mock.calls[0]?.[0]).toBe('child-original')
    expect(createChild).toHaveBeenCalledTimes(1)
    expect(prompts).toEqual(['child-original:first', 'child-original:next'])
    expect(second.status('alice', 'turn-2')).toMatchObject({ main: { sessionId: 'main-original' }, turns: [
      { requestId: 'turn-2', status: 'completed', children: [{ sessionId: 'child-original', status: 'completed' }] },
    ] })
    expect(second.status('other').turns).toEqual([])
    await second.close()
    journal.close()
    journal = await CoordinatorJournal.open(db)
    main.mockRejectedValueOnce(new CoordinatorContextError('主 Agent 不支持恢复原会话。'))
    const third = start(journal)
    await expect(third.start('alice', 'blocked', () => {}, undefined, 'turn-3')).rejects.toThrow(/不支持恢复/)
    expect(third.status('alice').main?.sessionId).toBe('main-original')
    expect(prompts).toHaveLength(2)
    expect(third.status('alice', 'turn-3').turns).toMatchObject([{ status: 'context_unavailable' }])
    await third.close()
  } finally { journal?.close(); await rm(dir, { recursive: true, force: true }) }
})


it('turns a crash-left running record into unconfirmed and refuses its replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-coordinator-interrupted-'))
  const db = join(dir, 'journal.sqlite')
  let journal: CoordinatorJournal | undefined
  try {
    journal = await CoordinatorJournal.open(db)
    expect(journal.reserve('alice', 'one', 'payload')).toBe('new')
    journal.beginRun('alice', 'one', 'run', 'test', 'default', 'original')
    journal.markRunSubmitted('alice', 'one', 'run')
    journal.close()
    journal = await CoordinatorJournal.open(db)
    expect(journal.turns('alice', 'one')).toMatchObject([
      { status: 'unconfirmed', children: [{ status: 'unconfirmed', sessionId: 'original' }] },
    ])
    expect(journal.childNeedsReconciliation('alice', { serverId: 'test', thread: 'default', sessionId: 'original' })).toBe(true)
    expect(journal.reserve('alice', 'one', 'payload')).toBe('duplicate')
    expect(journal.reserve('alice', 'one', 'different')).toBe('conflict')
  } finally { journal?.close(); await rm(dir, { recursive: true, force: true }) }
})
