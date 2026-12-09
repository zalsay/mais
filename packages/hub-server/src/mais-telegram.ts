import { z } from 'zod'
import type { MaisWebhookMessage } from './mais-webhook.js'

const userId = z.number().int().positive()
const updateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.object({
    date: z.number().int().positive(), text: z.string().trim().min(1).max(16_000),
    chat: z.object({ type: z.literal('private'), id: userId }),
    from: z.object({ id: userId, is_bot: z.literal(false) }),
  }),
})

export function readTelegramMessage(update: unknown, now = Date.now()): MaisWebhookMessage | undefined {
  const parsed = updateSchema.safeParse(update)
  if (!parsed.success) return undefined
  const { update_id, message } = parsed.data
  const age = now - message.date * 1000
  if (message.chat.id !== message.from.id || age < -60_000 || age > 5 * 60_000) return undefined
  return { eventId: String(update_id), senderId: String(message.from.id), conversationType: 'direct', text: message.text }
}

export async function sendTelegramReply(token: string, senderId: string, text: string, signal: AbortSignal): Promise<boolean> {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: senderId, text, link_preview_options: { is_disabled: true } }),
  })
  if (!res.ok) {
    void res.body?.cancel().catch(() => {})
    return false
  }
  const result = await res.json() as { ok?: boolean }
  return result.ok === true
}
