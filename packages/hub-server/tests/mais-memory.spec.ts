import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CoordinatorJournal } from '../src/coordinator-journal.js'
import { Coordinator, type CoordinatorTools } from '../src/coordinator.js'

it('keeps explicit Mais Bot memory owner-scoped and survives a journal reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-memory-'))
  const file = join(dir, 'state.sqlite')
  const journal = await CoordinatorJournal.open(file)
  const coordinator = new Coordinator({
    journal, worker: () => undefined,
    openMain: async (_owner: string, tools: CoordinatorTools) => ({
      sessionId: 'main-1', isAlive: () => true, close: () => {},
      async prompt() {
        tools.remember({ key: 'project', value: 'Mais' })
        expect(tools.recall({ key: 'project' })).toMatchObject([{ key: 'project', value: 'Mais' }])
        expect(() => tools.remember({ key: 'apiToken', value: 'not stored' })).toThrow(/敏感/)
      },
    }),
  })
  try {
    await coordinator.run('alice', 'remember this', () => {})
    expect(journal.recallMemory('bob')).toEqual([])
    expect(journal.recallMemory('alice')).toMatchObject([{ key: 'project', value: 'Mais' }])
  } finally { await coordinator.close(); journal.close() }
  const reopened = await CoordinatorJournal.open(file)
  try {
    expect(reopened.recallMemory('alice')).toMatchObject([{ key: 'project', value: 'Mais' }])
    expect(reopened.forgetMemory('alice', 'project')).toBe(true)
    expect(reopened.recallMemory('alice')).toEqual([])
  } finally { reopened.close(); await rm(dir, { recursive: true, force: true }) }
})
