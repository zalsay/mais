import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { HubServerConfig, MaisWebhookConnectorConfig } from './config.js'
import type { CoordinatorJournal, MaisConnectorStatus } from './coordinator-journal.js'
import { CoordinatorError, type Coordinator } from './coordinator.js'
import type { UserStore } from './user-store.js'
import { readTelegramMessage, sendTelegramReply } from './mais-telegram.js'
import { createFeishuReplySender, decryptFeishuEnvelope, readFeishuMessage, readFeishuUrlVerification, verifyFeishuSignature } from './mais-feishu.js'

const contentType = 'application/vnd.mais.webhook+json'
const connectorId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const senderId = z.string().trim().min(1).max(160)
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/)
const envelope = z.strictObject({
  eventId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/),
  senderId, conversationType: z.literal('direct'), text: z.string().trim().min(1).max(16_000),
})
const commonConfig = {
  id: connectorId, user: z.string().trim().min(1), userCreatedAt: z.iso.datetime(), secretEnv: envName,
  senderAllowlist: z.array(senderId).min(1).max(50),
}
const configSchema = z.union([
  z.strictObject({ ...commonConfig, provider: z.literal('generic').optional(), replyUrl: z.string().optional(), replyAuthEnv: envName.optional() }),
  z.strictObject({ ...commonConfig, provider: z.literal('telegram'), botTokenEnv: envName }),
  z.strictObject({ ...commonConfig, provider: z.literal('feishu'), appId: z.string().regex(/^cli_[A-Za-z0-9]{1,64}$/),
    appSecretEnv: envName, verificationTokenEnv: envName }),
])

type Connector = {
  config: MaisWebhookConnectorConfig
  secret: string
  callback?: { url: URL; token?: string }
  telegramToken?: string
  feishu?: { appId: string; verificationToken: string; sendReply: ReturnType<typeof createFeishuReplySender> }
}
export type MaisWebhookMessage = z.infer<typeof envelope> & { readonly replyMessageId?: string }

export function verifyMaisWebhookSignature(secret: string, id: string, timestamp: string, rawBody: Buffer | string,
  signature: string, now = Date.now()): boolean {
  if (!/^\d{10}(?:\d{3})?$/.test(timestamp) || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  const time = Number(timestamp) * (timestamp.length === 10 ? 1000 : 1)
  if (Math.abs(now - time) > 5 * 60_000) return false
  const expected = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(rawBody).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))
}

function readConnectors(config: HubServerConfig): Map<string, Connector> {
  const parsed = z.array(configSchema).max(32).parse(config.webhookConnectors ?? [])
  const entries = new Map<string, Connector>()
  for (const item of parsed) {
    if (entries.has(item.id)) throw new Error(`Duplicate Mais webhook connector: ${item.id}`)
    if (new Set(item.senderAllowlist).size !== item.senderAllowlist.length) throw new Error(`Duplicate allowlisted sender for ${item.id}`)
    const secret = process.env[item.secretEnv]
    if (!secret || Buffer.byteLength(secret) < 32) throw new Error(`Webhook ${item.id} requires a random secret of at least 32 bytes in ${item.secretEnv}`)
    if (item.provider === 'feishu') {
      const appSecret = process.env[item.appSecretEnv]
      const verificationToken = process.env[item.verificationTokenEnv]
      if (!appSecret || !verificationToken) throw new Error(`Webhook ${item.id} requires Feishu app secret and verification token`)
      entries.set(item.id, { config: item, secret, feishu: {
        appId: item.appId, verificationToken, sendReply: createFeishuReplySender(item.appId, appSecret),
      } })
      continue
    }
    if (item.provider === 'telegram') {
      const telegramToken = process.env[item.botTokenEnv]
      if (!telegramToken || !/^\d+:[A-Za-z0-9_-]+$/.test(telegramToken) || telegramToken.length > 256) throw new Error(`Webhook ${item.id} has no valid Telegram Bot API token`)
      if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) throw new Error(`Webhook ${item.id} has an invalid Telegram webhook secret`)
      if (item.senderAllowlist.some(sender => !/^[1-9]\d{0,15}$/.test(sender) || !Number.isSafeInteger(Number(sender)))) {
        throw new Error(`Webhook ${item.id} requires numeric Telegram user IDs`)
      }
      entries.set(item.id, { config: item, secret, telegramToken })
      continue
    }
    let callback: Connector['callback']
    if (item.replyUrl !== undefined) {
      const url = new URL(item.replyUrl)
      const local = ['127.0.0.1', '[::1]'].includes(url.hostname)
      if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password || url.hash) {
        throw new Error(`Webhook ${item.id} reply URL must use HTTPS or literal loopback HTTP, without credentials or fragment`)
      }
      const token = item.replyAuthEnv && process.env[item.replyAuthEnv]
      if (item.replyAuthEnv && !token) throw new Error(`Webhook ${item.id} reply token is missing`)
      callback = { url, token }
    } else if (item.replyAuthEnv) throw new Error(`Webhook ${item.id} reply token has no reply URL`)
    entries.set(item.id, { config: item, secret, callback })
  }
  return entries
}

export async function configureMaisWebhooks(app: FastifyInstance, config: HubServerConfig,
  users: UserStore, coordinator: Coordinator | undefined, journal: CoordinatorJournal | undefined): Promise<{
    stop(): void; wait(): Promise<void>
  } | undefined> {
  const connectors = readConnectors(config)
  if (!connectors.size) return
  if (!coordinator || !journal || !users.enabled) throw new Error('Mais webhooks require coordinator.stateFile and a personal account store')
  const pending = new Set<Promise<void>>()
  const lifetime = new AbortController()
  const ownerOf = (item: MaisWebhookConnectorConfig) => {
    const user = users.getUser(item.user)
    return user && user.createdAt === item.userCreatedAt ? JSON.stringify([user.username, user.createdAt]) : undefined
  }

  async function run(connector: Connector, owner: string, requestId: string, message: MaisWebhookMessage) {
    const { id } = connector.config
    let status: MaisConnectorStatus
    let text = ''
    try {
      // Use the same owner key and turn path as Web/CLI. No privilege to bypass worker policy.
      await coordinator!.start(owner, message.text, event => {
        if (event.type === 'text') text += event.text.slice(0, Math.max(0, 4000 - text.length))
      }, lifetime.signal, requestId)
      status = 'completed'
    } catch (error) {
      status = journal!.turns(owner, requestId)[0]?.status ?? (error instanceof CoordinatorError ? 'rejected' : 'failed')
    }
    // Never expose incomplete output that might have been cut off before the Agent could redact it.
    if (status !== 'completed' || ownerOf(connector.config) !== owner) text = ''
    journal!.finishConnectorEvent(id, message.eventId, status, text)
    if (!connector.callback && !connector.telegramToken && !connector.feishu) return
    if (lifetime.signal.aborted || ownerOf(connector.config) !== owner) {
      journal!.finishConnectorCallback(id, message.eventId, 'not_sent')
      return
    }
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])
    try {
      if (connector.telegramToken) {
        const fallback = status === 'completed' ? 'Mais Bot 已处理，本轮没有文本回复。' : `Mais Bot 未完成本轮（${status}）。请在 Mais 查看派单记录：${requestId}`
        const ok = await sendTelegramReply(connector.telegramToken, message.senderId, text.trim() || fallback, signal)
        journal!.finishConnectorCallback(id, message.eventId, ok ? 'sent' : 'unconfirmed')
        return
      }
      if (connector.feishu && message.replyMessageId) {
        const fallback = status === 'completed' ? 'Mais Bot 已处理，本轮没有文本回复。' : `Mais Bot 未完成本轮（${status}）。请在 Mais 查看派单记录：${requestId}`
        const ok = await connector.feishu.sendReply(message.replyMessageId, text.trim() || fallback, signal)
        journal!.finishConnectorCallback(id, message.eventId, ok ? 'sent' : 'unconfirmed')
        return
      }
      const { url, token } = connector.callback!
      const result = await fetch(url, {
        method: 'POST', redirect: 'error', signal,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ connectorId: id, eventId: message.eventId, senderId: message.senderId, requestId, status, text }),
      })
      void result.body?.cancel().catch(() => {})
      journal!.finishConnectorCallback(id, message.eventId, result.ok ? 'sent' : 'unconfirmed')
    } catch { journal!.finishConnectorCallback(id, message.eventId, 'unconfirmed') }
  }

  await app.register(async routes => {
    routes.removeContentTypeParser('application/json')
    routes.addContentTypeParser([contentType, 'application/json'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body))
    routes.post<{ Params: { connectorId: string } }>('/api/connectors/:connectorId/webhook', { bodyLimit: 100_000 }, async (request, reply) => {
      void reply.header('cache-control', 'no-store')
      const connector = connectors.get(request.params.connectorId)
      if (!connector) return reply.code(404).send({ error: 'connector_not_found' })
      const rawBody = request.body
      const isTelegram = connector.config.provider === 'telegram'
      const feishu = connector.feishu
      const platform = isTelegram || Boolean(feishu)
      const acknowledgement = feishu ? 200 : 202
      const expectedType = platform ? 'application/json' : contentType
      if (!Buffer.isBuffer(rawBody) || request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== expectedType) {
        return reply.code(415).send({ error: 'webhook_content_type_required' })
      }
      let authenticated = false
      let challengeOnly = false
      if (isTelegram) {
        const header = request.headers['x-telegram-bot-api-secret-token']
        if (typeof header === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(header) && header.length === connector.secret.length) {
          authenticated = timingSafeEqual(Buffer.from(header), Buffer.from(connector.secret))
        }
      } else if (feishu) {
        const timestamp = request.headers['x-lark-request-timestamp']
        const nonce = request.headers['x-lark-request-nonce']
        const signature = request.headers['x-lark-signature']
        challengeOnly = timestamp === undefined && nonce === undefined && signature === undefined
        authenticated = typeof timestamp === 'string' && typeof nonce === 'string' && typeof signature === 'string'
          && verifyFeishuSignature(connector.secret, timestamp, nonce, rawBody, signature)
      } else {
        const timestamp = request.headers['x-mais-timestamp']
        const signature = request.headers['x-mais-signature']
        authenticated = typeof timestamp === 'string' && typeof signature === 'string' &&
          verifyMaisWebhookSignature(connector.secret, connector.config.id, timestamp, rawBody, signature)
      }
      if (!authenticated && !challengeOnly) return reply.code(401).send({ error: 'invalid_webhook_signature' })
      let decoded: unknown
      try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)) } catch {
        return reply.code(challengeOnly ? 401 : 400).send({ error: challengeOnly ? 'invalid_webhook_signature' : 'invalid_webhook_body' })
      }
      let message: MaisWebhookMessage
      if (isTelegram) {
        const telegram = readTelegramMessage(decoded)
        if (!telegram) return reply.code(200).send({ ignored: true })
        message = telegram
      } else if (feishu) {
        const inner = decryptFeishuEnvelope(decoded, connector.secret)
        const challenge = readFeishuUrlVerification(inner, feishu.verificationToken)
        if (challenge) return reply.code(200).send(challenge)
        if (challengeOnly || inner === undefined) return reply.code(401).send({ error: 'invalid_webhook_signature' })
        const event = readFeishuMessage(inner, feishu)
        if (!event) return reply.code(200).send({ ignored: true })
        message = event
      } else {
        const parsed = envelope.safeParse(decoded)
        if (!parsed.success) return reply.code(400).send({ error: 'invalid_direct_message' })
        message = parsed.data
      }
      const owner = connector.config.senderAllowlist.includes(message.senderId) ? ownerOf(connector.config) : undefined
      if (!owner) return platform ? reply.code(200).send({ ignored: true }) : reply.code(403).send({ error: 'connector_access_denied' })
      const digest = createHash('sha256').update(feishu ? JSON.stringify(message) : rawBody).digest('hex')
      const id = connector.config.id
      const prior = journal.connectorEvent(id, message.eventId, owner, message.senderId)
      if (!prior && (pending.size >= 8 || lifetime.signal.aborted)) return reply.code(503).send({ error: 'connector_busy' })
      const requestId = `im_${randomUUID()}`
      const callbackStatus = connector.callback || connector.telegramToken || feishu ? 'pending' : 'not_configured'
      const claim = journal.claimConnectorEvent(id, message.eventId, message.senderId, owner, digest, requestId, callbackStatus)
      if (claim === 'conflict') return platform ? reply.code(200).send({ ignored: true }) : reply.code(409).send({ error: 'connector_event_conflict' })
      if (claim === 'duplicate') {
        const receipt = prior ?? journal.connectorEvent(id, message.eventId, owner, message.senderId)
        return reply.code(acknowledgement).send(platform ? { accepted: true } : { accepted: true, duplicate: true, ...receipt })
      }
      const work = run(connector, owner, requestId, message).catch(error => {
        app.log.error(error, 'Mais webhook result could not be persisted')
      }).finally(() => { pending.delete(work) })
      pending.add(work)
      return reply.code(acknowledgement).send(platform ? { accepted: true } : { accepted: true, requestId, status: 'received', callbackStatus })
    })
  })
  return { stop: () => lifetime.abort(), wait: async () => { await Promise.allSettled(pending) } }
}
