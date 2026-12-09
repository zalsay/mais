import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CoordinatorJournal } from '../src/coordinator-journal.js'
import { verifyMaisWebhookSignature } from '../src/mais-webhook.js'

it('accepts only fresh HMAC webhook signatures and keeps connector event receipts idempotent', async () => {
  const secret = 'connector-secret'
  const body = JSON.stringify({ eventId: 'evt-1', senderId: 'alice-im', text: 'hello' })
  const timestamp = String(Date.now())
  const signature = `sha256=${createHmac('sha256', secret).update(`generic.${timestamp}.`).update(body).digest('hex')}`
  expect(verifyMaisWebhookSignature(secret, 'generic', timestamp, body, signature)).toBe(true)
  expect(verifyMaisWebhookSignature(secret, 'generic', String(Date.now() - 10 * 60_000), body, signature)).toBe(false)
  expect(verifyMaisWebhookSignature(secret, 'generic', timestamp, body + 'x', signature)).toBe(false)

  expect(verifyMaisWebhookSignature(secret, 'other', timestamp, body, signature)).toBe(false)

  const dir = await mkdtemp(join(tmpdir(), 'mais-webhook-'))
  const file = join(dir, 'state.sqlite')
  const journal = await CoordinatorJournal.open(file)
  try {
    expect(journal.claimConnectorEvent('generic', 'evt-1', 'alice-im', 'alice', 'digest-a', 'req-1', 'not_configured')).toBe('new')
    expect(journal.claimConnectorEvent('generic', 'evt-1', 'alice-im', 'alice', 'digest-a', 'req-1', 'not_configured')).toBe('duplicate')
    expect(journal.claimConnectorEvent('generic', 'evt-1', 'alice-im', 'alice', 'digest-b', 'req-2')).toBe('conflict')
    expect(journal.claimConnectorEvent('generic', 'evt-1', 'alice-im', 'bob', 'digest-a', 'req-3')).toBe('conflict')
    expect(journal.connectorEvent('generic', 'evt-1', 'bob', 'alice-im')).toBeUndefined()
    journal.close()
    const reopened = await CoordinatorJournal.open(file)
    try {
      expect(reopened.connectorEvent('generic', 'evt-1', 'alice', 'alice-im')).toMatchObject({ status: 'unconfirmed', requestId: 'req-1' })
      expect(reopened.claimConnectorEvent('generic', 'evt-1', 'alice-im', 'alice', 'digest-a', 'req-4')).toBe('duplicate')
    } finally { reopened.close() }
  } finally { journal.close(); await rm(dir, { recursive: true, force: true }) }
})

it('maps only fresh human Telegram private text to the common direct message envelope', async () => {
  const { readTelegramMessage } = await import('../src/mais-telegram.js')
  const now = Date.now()
  const message = { date: Math.floor(now / 1000), text: ' hello ', chat: { type: 'private', id: 123 }, from: { id: 123, is_bot: false } }
  expect(readTelegramMessage({ update_id: 456, message }, now)).toEqual({ eventId: '456', senderId: '123', conversationType: 'direct', text: 'hello' })
  expect(readTelegramMessage({ update_id: 456, message: { ...message, chat: { type: 'group', id: 123 } } }, now)).toBeUndefined()
  expect(readTelegramMessage({ update_id: 456, message: { ...message, from: { id: 123, is_bot: true } } }, now)).toBeUndefined()
  expect(readTelegramMessage({ update_id: 456, message }, now + 600_000)).toBeUndefined()
})

it('accepts a Telegram webhook secret, sends a reply to the allowlisted private chat and ignores retries', async () => {
  const { default: Fastify } = await import('fastify')
  const { resolveHubConfig } = await import('../src/config.js')
  const { Coordinator } = await import('../src/coordinator.js')
  const { configureMaisWebhooks } = await import('../src/mais-webhook.js')
  const { UserStore } = await import('../src/user-store.js')
  const { vi } = await import('vitest')
  const dir = await mkdtemp(join(tmpdir(), 'mais-telegram-'))
  const journal = await CoordinatorJournal.open(join(dir, 'state.sqlite'))
  const users = new UserStore(join(dir, 'users.yaml'))
  const user = users.createUser({ username: 'alice', password: 'test-password', role: 'user' })
  const app = Fastify()
  const secret = 'test-secret-012345678901234567890123456789'
  const token = '12345:fake-token'
  vi.stubEnv('MAIS_TEST_TG_SECRET', secret)
  vi.stubEnv('MAIS_TEST_TG_TOKEN', token)
  const sent = vi.fn(async () => Response.json({ ok: true }))
  vi.stubGlobal('fetch', sent)
  let runs = 0
  const coordinator = new Coordinator({ journal, worker: () => undefined, openMain: async () => ({
    sessionId: 'same-main', isAlive: () => true, close: () => {},
    async prompt(_id, text, emit) { runs++; emit(`reply: ${text}`) },
  }) })
  const config = resolveHubConfig({ webhookConnectors: [{ id: 'telegram-main', provider: 'telegram',
    botTokenEnv: 'MAIS_TEST_TG_TOKEN', secretEnv: 'MAIS_TEST_TG_SECRET', user: user.username, userCreatedAt: user.createdAt,
    senderAllowlist: ['123'],
  }] })
  const runtime = await configureMaisWebhooks(app, config, users, coordinator, journal)
  try {
    const url = '/api/connectors/telegram-main/webhook'
    const payload = { update_id: 456, message: { date: Math.floor(Date.now() / 1000), text: 'hello',
      chat: { type: 'private', id: 123 }, from: { id: 123, is_bot: false } } }
    const post = (value: string, body = payload) => app.inject({ method: 'POST', url, headers: {
      'content-type': 'application/json', 'x-telegram-bot-api-secret-token': value,
    }, payload: body })
    expect((await post('not-authorized')).statusCode).toBe(401)
    expect((await post(secret, { ...payload, message: { ...payload.message, chat: { id: 123, type: 'group' } } })).json()).toEqual({ ignored: true })
    expect((await post(secret)).statusCode).toBe(202)
    await runtime?.wait()
    expect(sent).toHaveBeenCalledExactlyOnceWith(`https://api.telegram.org/bot${token}/sendMessage`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ chat_id: '123', text: 'reply: hello', link_preview_options: { is_disabled: true } }),
    }))
    expect((await post(secret)).statusCode).toBe(202)
    expect(runs).toBe(1)
    expect(sent).toHaveBeenCalledTimes(1)
  } finally {
    runtime?.stop()
    await coordinator.close()
    await runtime?.wait()
    await app.close()
    journal.close()
    vi.unstubAllGlobals(); vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('verifies and maps Feishu v2 private text events while ignoring group and non-text messages', async () => {
  const { verifyFeishuSignature, readFeishuMessage, readFeishuUrlVerification } = await import('../src/mais-feishu.js')
  const auth = { appId: 'cli_test', verificationToken: 'token' }
  const body = JSON.stringify({ schema: '2.0', header: { event_id: 'evt-feishu', event_type: 'im.message.receive_v1', app_id: auth.appId, token: auth.verificationToken }, event: {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_123' } },
    message: { message_id: 'om_123', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: ' hello ' }) },
  } })
  const timestamp = '1700000000'
  const nonce = 'nonce'
  const key = 'encrypt-key'
  const { createHash } = await import('node:crypto')
  const signature = createHash('sha256').update(`${timestamp}${nonce}${key}${body}`).digest('hex')
  expect(verifyFeishuSignature(key, timestamp, nonce, body, signature, 1700000000000)).toBe(true)
  expect(readFeishuMessage(JSON.parse(body), auth)).toMatchObject({ eventId: 'evt-feishu', senderId: 'ou_123', conversationType: 'direct', text: 'hello', replyMessageId: 'om_123' })
  expect(readFeishuMessage({ ...JSON.parse(body), event: { ...JSON.parse(body).event, message: { ...JSON.parse(body).event.message, chat_type: 'group' } } }, auth)).toBeUndefined()
  expect(readFeishuMessage({ ...JSON.parse(body), event: { ...JSON.parse(body).event, message: { ...JSON.parse(body).event.message, message_type: 'post' } } }, auth)).toBeUndefined()
  expect(readFeishuUrlVerification({ type: 'url_verification', challenge: 'challenge', token: 'token' }, 'token')).toEqual({ challenge: 'challenge' })
})

it('accepts encrypted Feishu challenges and signed private events, and replies only once across re-encrypted retries', async () => {
  const { createCipheriv, createHash, randomBytes } = await import('node:crypto')
  const { default: Fastify } = await import('fastify')
  const { resolveHubConfig } = await import('../src/config.js')
  const { Coordinator } = await import('../src/coordinator.js')
  const { configureMaisWebhooks } = await import('../src/mais-webhook.js')
  const { UserStore } = await import('../src/user-store.js')
  const { vi } = await import('vitest')
  const dir = await mkdtemp(join(tmpdir(), 'mais-feishu-'))
  const journal = await CoordinatorJournal.open(join(dir, 'state.sqlite'))
  const users = new UserStore(join(dir, 'users.yaml'))
  const user = users.createUser({ username: 'alice', password: 'test-password', role: 'user' })
  const app = Fastify()
  const key = 'test-encryption-key-12345678901234567890'
  const token = 'verification-token'
  vi.stubEnv('MAIS_TEST_FS_KEY', key)
  vi.stubEnv('MAIS_TEST_FS_TOKEN', token)
  vi.stubEnv('MAIS_TEST_FS_SECRET', 'app-secret')
  const sent = vi.fn(async (url: string) => Response.json(url.endsWith('/reply')
    ? { code: 0, data: { message_id: 'om_reply' } }
    : { code: 0, tenant_access_token: 'tenant-token', expire: 7200 }))
  vi.stubGlobal('fetch', sent)
  let runs = 0
  const coordinator = new Coordinator({ journal, worker: () => undefined, openMain: async () => ({
    sessionId: 'same-main', isAlive: () => true, close: () => {},
    async prompt(_id, text, emit) { runs++; emit(`reply: ${text}`) },
  }) })
  let runtime
  try {
    runtime = await configureMaisWebhooks(app, resolveHubConfig({ webhookConnectors: [{ id: 'feishu-main', provider: 'feishu',
      appId: 'cli_test', appSecretEnv: 'MAIS_TEST_FS_SECRET', verificationTokenEnv: 'MAIS_TEST_FS_TOKEN',
      secretEnv: 'MAIS_TEST_FS_KEY', user: user.username, userCreatedAt: user.createdAt, senderAllowlist: ['ou_test'],
    }] }), users, coordinator, journal)
    const payload = { schema: '2.0', header: { event_id: 'event-1', event_type: 'im.message.receive_v1', app_id: 'cli_test', token }, event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_test' } },
      message: { message_id: 'om_test', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hello' }) },
    } }
    function post(value: unknown, signed: boolean) {
      const iv = randomBytes(16)
      const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), iv)
      const body = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64') })
      const timestamp = String(Math.floor(Date.now() / 1000))
      const nonce = 'nonce'
      const signature = createHash('sha256').update(`${timestamp}${nonce}${key}${body}`).digest('hex')
      return app.inject({ method: 'POST', url: '/api/connectors/feishu-main/webhook', payload: body, headers: {
        'content-type': 'application/json', ...(signed ? { 'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce, 'x-lark-signature': signature } : {}),
      } })
    }
    expect((await post({ type: 'url_verification', token, challenge: 'challenge' }, false)).json()).toEqual({ challenge: 'challenge' })
    expect((await post(payload, false)).statusCode).toBe(401)
    expect((await post(payload, true)).statusCode).toBe(200)
    await runtime?.wait()
    expect(sent).toHaveBeenNthCalledWith(2, 'https://open.feishu.cn/open-apis/im/v1/messages/om_test/reply', expect.objectContaining({
      headers: expect.objectContaining({ authorization: 'Bearer tenant-token' }),
      body: JSON.stringify({ content: JSON.stringify({ text: 'reply: hello' }), msg_type: 'text' }),
    }))
    expect((await post(payload, true)).statusCode).toBe(200)
    expect(runs).toBe(1)
    expect(sent).toHaveBeenCalledTimes(2)
    expect(journal.connectorEvent('feishu-main', 'event-1', JSON.stringify([user.username, user.createdAt]), 'ou_test')?.callbackStatus).toBe('sent')
  } finally {
    runtime?.stop(); await coordinator.close(); await runtime?.wait(); await app.close(); journal.close()
    vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true })
  }
})

