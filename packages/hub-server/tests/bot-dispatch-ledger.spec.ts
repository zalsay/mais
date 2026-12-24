import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { BotDispatchLedger } from '../src/bot-dispatch-ledger.js'

const request = { botId: 'alice', requestId: 'request-1', shareId: 'shared', serverId: 'node-a', sessionId: 'original', text: 'continue' }

it('retains receipts across reopen, does not replay unfinished sends, and isolates Bots and targets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mais-receipts-'))
  const path = join(dir, 'ledger.sqlite')
  let ledger: BotDispatchLedger | undefined
  try {
    await expect(BotDispatchLedger.open(':memory:')).rejects.toThrow(/persistent filesystem path/)
    ledger = await BotDispatchLedger.open(path)
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)
    const first = ledger.claim(request)
    expect(first.kind).toBe('new')
    expect(ledger.claim(request)).toMatchObject({ kind: 'existing', receipt: { status: 'sending' } })
    expect(ledger.claim({ ...request, text: 'different' })).toEqual({ kind: 'conflict' })
    expect(ledger.claim({ ...request, sessionId: 'replacement' })).toEqual({ kind: 'conflict' })
    expect(ledger.read({ ...request, botId: 'bob' })).toBeUndefined()
    ledger.finish(request, 'accepted')
    const pending = { ...request, requestId: 'request-2' }
    expect(ledger.claim(pending).kind).toBe('new')
    ledger.close()
    ledger = await BotDispatchLedger.open(path)
    expect(ledger.claim(request)).toMatchObject({ kind: 'existing', receipt: { status: 'accepted' } })
    expect(ledger.claim(pending)).toMatchObject({ kind: 'existing', receipt: { status: 'unconfirmed' } })
    expect(ledger.claim({ ...request, botId: 'bob' }).kind).toBe('new')

    ledger.upsertMentionRecord('alice', {
      id: 'coord-u-1',
      role: 'user',
      text: '你好',
      mentions: ['@🔍 Explore｜Greeting'],
      time: 1000,
    })
    ledger.upsertMentionRecord('alice', {
      id: 'coord-a-1',
      role: 'assistant',
      text: '🔍 Explore｜Greeting 正在思考…',
      badge: '🔍 Explore｜Greeting',
      thinkingAgent: '🔍 Explore｜Greeting',
      mentionState: 'thinking',
      shareId: 'web_1',
      promptText: '你好',
      sessionTarget: { serverId: 'node-a', sessionId: 'original' },
      time: 1001,
    })
    ledger.upsertMentionRecord('alice', {
      id: 'coord-a-1',
      role: 'assistant',
      text: '已完成检查',
      badge: '🔍 Explore｜Greeting',
      thinkingAgent: '🔍 Explore｜Greeting',
      mentionState: 'done',
      shareId: 'web_1',
      promptText: '你好',
      sessionTarget: { serverId: 'node-a', sessionId: 'original' },
      time: 1001,
    })
    ledger.close()
    ledger = await BotDispatchLedger.open(path)
    expect(ledger.listMentionRecords('alice')).toEqual([
      { id: 'coord-u-1', role: 'user', text: '你好', mentions: ['@🔍 Explore｜Greeting'], time: 1000 },
      {
        id: 'coord-a-1',
        role: 'assistant',
        text: '已完成检查',
        badge: '🔍 Explore｜Greeting',
        thinkingAgent: '🔍 Explore｜Greeting',
        mentionState: 'done',
        shareId: 'web_1',
        promptText: '你好',
        sessionTarget: { serverId: 'node-a', sessionId: 'original' },
        time: 1001,
      },
    ])
    expect(ledger.listMentionRecords('bob')).toEqual([])

    // Joined Bot aliases persist on the server and clear cleanly back to the remote title
    const savedGrant = ledger.saveGrant('alice', { serverId: 'node-a', sessionId: 'original' }, 'Original Title', true)
    expect(savedGrant).toMatchObject({ label: 'Original Title', canSend: true })
    expect(ledger.renameGrant('alice', { serverId: 'node-a', sessionId: 'original' }, '自定义 Bot 名')).toMatchObject({
      label: 'Original Title',
      alias: '自定义 Bot 名',
    })
    ledger.close()
    ledger = await BotDispatchLedger.open(path)
    expect(ledger.listGrants('alice')).toEqual([
      expect.objectContaining({
        serverId: 'node-a',
        sessionId: 'original',
        label: 'Original Title',
        alias: '自定义 Bot 名',
        canSend: true,
      }),
    ])
    expect(ledger.saveGrant('alice', { serverId: 'node-a', sessionId: 'original' }, 'Refreshed Title', true)).toMatchObject({
      label: 'Refreshed Title',
      alias: '自定义 Bot 名',
    })
    expect(ledger.renameGrant('alice', { serverId: 'node-a', sessionId: 'original' }, null)?.alias).toBeUndefined()
    expect(ledger.listGrants('alice')[0]?.alias).toBeUndefined()

    // Recent Bots preserve latest openedAt, coalesce metadata, prune to limit, persist across reopen, and isolate users
    expect(ledger.upsertRecentBot('alice', {
      serverId: 'node-a',
      sessionId: 's-1',
      openedAt: 2000,
      title: 'Session 1',
      cwd: '/repo',
    }, 2)).toEqual([
      { serverId: 'node-a', sessionId: 's-1', openedAt: 2000, title: 'Session 1', cwd: '/repo' },
    ])
    // Older metadata sync must not rewind openedAt, while filling new preview fields
    expect(ledger.upsertRecentBot('alice', {
      serverId: 'node-a',
      sessionId: 's-1',
      openedAt: 1500,
      summaryText: 'Synced preview',
    }, 2)).toEqual([
      { serverId: 'node-a', sessionId: 's-1', openedAt: 2000, title: 'Session 1', cwd: '/repo', summaryText: 'Synced preview' },
    ])
    ledger.upsertRecentBot('alice', { serverId: 'node-a', sessionId: 's-2', openedAt: 3000, title: 'Session 2' }, 2)
    ledger.upsertRecentBot('alice', { serverId: 'node-b', sessionId: 's-3', openedAt: 4000, title: 'Session 3' }, 2)
    ledger.upsertRecentBot('bob', { serverId: 'node-a', sessionId: 'bob-1', openedAt: 5000, title: 'Bob Session' }, 2)
    ledger.close()
    ledger = await BotDispatchLedger.open(path)
    expect(ledger.listRecentBots('alice', 8).map(item => item.sessionId)).toEqual(['s-3', 's-2'])
    expect(ledger.listRecentBots('bob', 8).map(item => item.sessionId)).toEqual(['bob-1'])
    ledger.removeRecentBot('alice', { serverId: 'node-a', sessionId: 's-2' })
    expect(ledger.listRecentBots('alice', 8).map(item => item.sessionId)).toEqual(['s-3'])
    ledger.clearRecentBots('alice')
    expect(ledger.listRecentBots('alice', 8)).toEqual([])
    expect(ledger.listRecentBots('bob', 8).map(item => item.sessionId)).toEqual(['bob-1'])
  } finally {
    ledger?.close()
    await rm(dir, { recursive: true, force: true })
  }
})
