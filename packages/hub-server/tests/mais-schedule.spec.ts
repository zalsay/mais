import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CoordinatorJournal } from '../src/coordinator-journal.js'
import { Coordinator, type CoordinatorTools } from '../src/coordinator.js'
import { MaisScheduler } from '../src/mais-scheduler.js'

it('persists owner-scoped interval schedules and runs a due schedule through the existing main session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-schedule-'))
  const journal = await CoordinatorJournal.open(join(dir, 'state.sqlite'))
  const prompts: string[] = []
  const coordinator = new Coordinator({
    journal,
    worker: () => undefined,
    openMain: async (_owner: string, tools: CoordinatorTools) => ({
      sessionId: 'main-1', isAlive: () => true, close: () => {},
      async prompt(_id, text, emit) {
        prompts.push(text)
        if (prompts.length === 1) {
          const schedule = tools.createSchedule({ prompt: 'check the board', intervalMs: 60_000 })
          expect(tools.listSchedules()).toEqual([schedule])
        } else emit('board checked')
      },
    }),
  })
  try {
    await coordinator.run('alice', 'create a schedule', () => {})
    expect(journal.listSchedules('bob')).toEqual([])
    const schedule = journal.listSchedules('alice')[0]!
    const scheduler = new MaisScheduler(journal, coordinator, owner => owner === 'alice', () => {})
    await scheduler.tick(schedule.nextRunAt)
    expect(prompts).toEqual(['create a schedule'])
    expect(journal.activateSchedule('bob', schedule.scheduleId)).toBeUndefined()
    expect(journal.activateSchedule('alice', schedule.scheduleId)).toMatchObject({ status: 'active' })
    await scheduler.tick(schedule.nextRunAt)
    await scheduler.tick(schedule.nextRunAt)
    expect(prompts).toEqual(['create a schedule', 'check the board'])
    expect(journal.listSchedules('alice')[0]).toMatchObject({ lastStatus: 'completed', lastRequestId: expect.stringMatching(/^sched_/), lastResult: 'board checked', status: 'active' })
    const once = journal.createSchedule('alice', { prompt: 'only once', runAt: Date.now() + 30_000 })
    journal.activateSchedule('alice', once.scheduleId)
    const [inFlight] = journal.claimDueSchedules(once.nextRunAt, 1)
    expect(inFlight?.schedule.scheduleId).toBe(once.scheduleId)
    const file = join(dir, 'state.sqlite')
    await coordinator.close()
    journal.close()
    const reopened = await CoordinatorJournal.open(file)
    try {
      const [saved] = reopened.listSchedules('alice')
      expect(saved).toMatchObject({ scheduleId: schedule.scheduleId, nextRunAt: schedule.nextRunAt + 60_000, lastStatus: 'completed' })
      expect(reopened.listSchedules('alice').find(item => item.scheduleId === once.scheduleId)).toMatchObject({
        lastStatus: 'unconfirmed', status: 'finished', lastRequestId: inFlight!.requestId,
      })
      expect(reopened.claimDueSchedules(schedule.nextRunAt, 10)).toEqual([])
    } finally { reopened.close() }
  } finally { await coordinator.close(); journal.close(); await rm(dir, { recursive: true, force: true }) }
})
