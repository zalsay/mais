import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { MaisWebhookMessage } from './mais-webhook.js'

const challengeSchema = z.object({ type: z.literal('url_verification'), challenge: z.string().min(1).max(1024), token: z.string() })
const eventSchema = z.object({
  schema: z.literal('2.0'),
  header: z.object({
    event_id: z.string().min(1).max(160), event_type: z.literal('im.message.receive_v1'),
    app_id: z.string(), token: z.string(),
  }),
  event: z.object({
    sender: z.object({ sender_type: z.literal('user'), sender_id: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9_-]{1,150}$/) }) }),
    message: z.object({
      message_id: z.string().regex(/^om_[A-Za-z0-9_-]{1,150}$/), chat_type: z.literal('p2p'), message_type: z.literal('text'),
      content: z.string().max(64_000),
    }),
  }),
})
const textContent = z.object({ text: z.string().trim().min(1).max(16_000) })
const apiBase = 'https://open.feishu.cn/open-apis'

export function verifyFeishuSignature(encryptKey: string, timestamp: string, nonce: string, rawBody: Buffer | string, signature: string, now = Date.now()): boolean {
  if (!/^\d{10}$/.test(timestamp) || !/^\S{1,128}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return false
  if (Math.abs(now - Number(timestamp) * 1000) > 5 * 60_000) return false
  const expected = createHash('sha256').update(`${timestamp}${nonce}${encryptKey}`).update(rawBody).digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'))
}

export function decryptFeishuEnvelope(data: unknown, encryptKey: string): unknown {
  const parsed = z.object({ encrypt: z.string().min(44).max(100_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).safeParse(data)
  if (!parsed.success) return
  const encrypted = Buffer.from(parsed.data.encrypt, 'base64')
  if (encrypted.length < 32 || encrypted.length % 16 !== 0) return
  try {
    const cipher = createDecipheriv('aes-256-cbc', createHash('sha256').update(encryptKey).digest(), encrypted.subarray(0, 16))
    const payload = Buffer.concat([cipher.update(encrypted.subarray(16)), cipher.final()])
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as unknown
  } catch { return undefined }
}

function tokenMatches(token: string, expected: string): boolean {
  const left = Buffer.from(token), right = Buffer.from(expected)
  return right.length > 0 && left.length === right.length && timingSafeEqual(left, right)
}

export function readFeishuUrlVerification(value: unknown, token: string): { challenge: string } | undefined {
  const parsed = challengeSchema.safeParse(value)
  if (parsed.success && tokenMatches(parsed.data.token, token)) return { challenge: parsed.data.challenge }
}

export function readFeishuMessage(value: unknown, auth: { appId: string; verificationToken: string }): MaisWebhookMessage | undefined {
  const parsed = eventSchema.safeParse(value)
  if (!parsed.success) return
  const { header, event } = parsed.data
  if (header.app_id !== auth.appId || !tokenMatches(header.token, auth.verificationToken)) return
  let content: unknown
  try { content = JSON.parse(event.message.content) } catch { return }
  const text = textContent.safeParse(content)
  if (!text.success) return
  return {
    eventId: header.event_id, senderId: event.sender.sender_id.open_id, conversationType: 'direct',
    text: text.data.text, replyMessageId: event.message.message_id,
  }
}

export function createFeishuReplySender(appId: string, appSecret: string) {
  let cached: { token: string; expiresAt: number } | undefined
  const tokenSchema = z.object({ code: z.literal(0), tenant_access_token: z.string().min(1).max(4096), expire: z.number().positive() })
  return async (messageId: string, text: string, signal: AbortSignal): Promise<boolean> => {
    const post = (path: string, body: object, token?: string) => fetch(`${apiBase}${path}`, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
    if (!cached || cached.expiresAt <= Date.now()) {
      const response = await post('/auth/v3/tenant_access_token/internal', { app_id: appId, app_secret: appSecret })
      if (!response.ok) { void response.body?.cancel().catch(() => {}); return false }
      const result = tokenSchema.safeParse(await response.json())
      if (!result.success) return false
      cached = { token: result.data.tenant_access_token, expiresAt: Date.now() + Math.max(0, result.data.expire - 60) * 1000 }
    }
    const response = await post(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      content: JSON.stringify({ text }), msg_type: 'text',
    }, cached.token)
    if (!response.ok) { cached = undefined; void response.body?.cancel().catch(() => {}); return false }
    const result = z.object({ code: z.literal(0), data: z.object({ message_id: z.string().min(1) }) }).safeParse(await response.json())
    if (!result.success) cached = undefined
    return result.success
  }
}
