import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CoordinatorJournal } from '../src/coordinator-journal.js'
import { Coordinator, type CoordinatorTools } from '../src/coordinator.js'

it('lets the main Mais Bot manage owner-scoped tasks and links remote runs without treating them as board completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-board-'))
  let taskId = ''
  const journal = await CoordinatorJournal.open(join(dir, 'state.sqlite'))
  const coordinator = new Coordinator({
    journal,
    worker: () => ({ newSession: async () => 'child-original', prompt: async () => 'result' }),
    openMain: async (_owner: string, tools: CoordinatorTools) => ({
      sessionId: 'main-original', isAlive: () => true, close: () => {},
      async prompt() {
        taskId = tools.createTask({ title: 'Update task A' }).taskId
        tools.updateTask({ taskId, status: 'in_progress' })
        await tools.delegate({ serverId: 'test', task: 'work on task A', taskId })
      },
    }),
  })
  try {
    await coordinator.run('alice', 'work', () => {})
    expect(coordinator.listTasks('bob')).toEqual([])
    expect(coordinator.listTasks('alice')).toMatchObject([
      { taskId, status: 'in_progress', runs: [{ sessionId: 'child-original', status: 'completed' }] },
    ])
  } finally { await coordinator.close(); journal.close(); await rm(dir, { recursive: true, force: true }) }
})

it('settles independent children in parallel, and applies late ACP receipts to only the original run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-settlement-'))
  const journal = await CoordinatorJournal.open(join(dir, 'state.sqlite'))
  let finishLate!: (text: string) => void
  let started!: () => void
  const lateStarted = new Promise<void>(resolve => { started = resolve })
  const late = new Promise<string>(resolve => { finishLate = resolve })
  const calls: string[] = []
  let taskId = ''
  const coordinator = new Coordinator({
    journal,
    worker: serverId => ({
      newSession: async () => `child-${serverId}`,
      prompt: async (id) => {
        calls.push(id)
        if (id === 'child-a') { started(); return late }
        return 'B result'
      },
    }),
    openMain: async (_owner, tools) => ({
      sessionId: 'main-original', isAlive: () => true, close: () => {},
      async prompt() {
        taskId = tools.createTask({ title: 'Work in parallel' }).taskId
        await tools.delegateMany([{ serverId: 'a', task: 'A', taskId }, { serverId: 'b', task: 'B', taskId }])
      },
    }),
  })
  try {
    const turn = coordinator.start('alice', 'start batch', () => {}, undefined, 'batch')
    await Promise.race([turn.then(() => { throw new Error('Batch ended before A started') }), lateStarted])
    expect(calls).toEqual(['child-a', 'child-b'])
    expect(coordinator.cancel('alice', 'batch')).toBe(true)
    await turn
    const status = () => coordinator.listTasks('alice').find(task => task.taskId === taskId)!.runs.find(run => run.sessionId === 'child-a')!.status
    expect(status()).toBe('unconfirmed')
    finishLate('A result')
    await Promise.resolve()
    await Promise.resolve()
    expect(status()).toBe('completed')
    expect(coordinator.listTasks('alice')[0]?.status).toBe('todo')
    expect(calls).toHaveLength(2)
  } finally { finishLate('cleanup'); await coordinator.close(); journal.close(); await rm(dir, { recursive: true, force: true }) }
})

it('hands off to an existing child only and records the transfer separately from task completion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-handoff-'))
  const journal = await CoordinatorJournal.open(join(dir, 'state.sqlite'))
  const prompts: Array<[string, string]> = []
  let created = 0
  const coordinator = new Coordinator({
    journal,
    worker: () => ({
      newSession: async () => `child-${++created}`,
      prompt: async (id, text) => { prompts.push([id, text]); return 'ok' },
    }),
    openMain: async (_owner, tools) => ({
      sessionId: 'main-original', isAlive: () => true, close: () => {},
      async prompt() {
        const { taskId } = tools.createTask({ title: 'Transfer this task' })
        const args = { serverId: 'test', task: 'reviewed context and next action', taskId }
        await expect(tools.handoff(args)).rejects.toThrow(/原有子会话/)
        await tools.delegate({ ...args, task: 'initial setup' })
        await tools.handoff(args)
      },
    }),
  })
  try {
    await coordinator.run('alice', 'handoff', () => {})
    expect(prompts).toEqual([['child-1', 'initial setup'], ['child-1', 'reviewed context and next action']])
    expect(coordinator.listTasks('alice')).toMatchObject([{ status: 'todo', runs: [{ kind: 'handoff' }, { kind: 'delegate' }] }])
  } finally { await coordinator.close(); journal.close(); await rm(dir, { recursive: true, force: true }) }
})
