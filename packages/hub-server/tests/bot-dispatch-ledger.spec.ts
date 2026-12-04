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
  } finally {
    ledger?.close()
    await rm(dir, { recursive: true, force: true })
  }
})
