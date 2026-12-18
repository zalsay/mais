import { createHash, createPrivateKey, sign } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { connect, constants } from 'node:http2'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { MaisApnsConfig } from './config.js'
import { DshNativeClient } from './dsh-native-client.js'
import { projectNativeMessage } from './native-chat.js'
import { openPrivateSqlite } from './private-sqlite.js'

const configSchema = z.strictObject({
  environment: z.enum(['sandbox', 'production']),
  teamId: z.string().regex(/^[A-Z0-9]{10}$/),
  keyId: z.string().regex(/^[A-Z0-9]{10}$/),
  keyFile: z.string().min(1),
  stateFile: z.string().min(1),
})
type Runtime = { baseUrl: string; token: string; sessionId: string }
type Destination = 'chat' | 'todos'
type Device = { id: string; owner: string; token: string; sessionDigest: string }
type Page = {
  cursor: number
  records: { event?: { seq: number; type: string; data?: { reason?: { kind?: string } } } }[]
}

export function completedReplyCursors(page: Page, after: number): number[] {
  const replies: number[] = []
  let hasReply = false
  for (const record of page.records) {
    const event = record.event
    if (!event) continue
    if (event.type === 'turn/start') hasReply = false
    if (event.type === 'assistant/message' && projectNativeMessage(record)?.role === 'assistant') hasReply = true
    if (event.type === 'turn/end') {
      if (event.seq > after && hasReply && event.data?.reason?.kind === 'completed') replies.push(event.seq)
      hasReply = false
    }
  }
  return replies
}

export function iosPushPayload(destination: Destination) {
  return {
    aps: {
      alert: destination === 'chat'
        ? { title: 'Mais Bot', body: '你收到了一条新回复。' }
        : { title: 'Mais 待办', body: '有一项新待办需要你确认。' },
      sound: 'default',
      'thread-id': destination,
    },
    destination,
  }
}

function apnsSender(config: MaisApnsConfig) {
  const stat = lstatSync(config.keyFile)
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('APNs key file must be a private regular file (0600)')
  const key = createPrivateKey(readFileSync(config.keyFile))
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('APNs signing requires a P-256 private key')
  }
  const origin = config.environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com'
  let bearer = ''
  let issuedAt = 0
  return async (token: string, id: string, destination: Destination): Promise<number> => {
    const now = Math.floor(Date.now() / 1000)
    if (now - issuedAt >= 45 * 60) {
      const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: config.keyId })).toString('base64url')
      const claims = Buffer.from(JSON.stringify({ iss: config.teamId, iat: now })).toString('base64url')
      const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
      bearer = `${header}.${claims}.${signature.toString('base64url')}`
      issuedAt = now
    }

    const connection = connect(origin)
    try {
      return await new Promise<number>((resolve, reject) => {
        connection.once('error', reject)
        const stream = connection.request({
          ':method': 'POST',
          ':path': `/3/device/${token}`,
          'authorization': `bearer ${bearer}`,
          'apns-topic': 'com.meetlife.mais',
          'apns-push-type': 'alert',
          'apns-collapse-id': id,
          'apns-expiration': String(now + 3600),
          'content-type': 'application/json',
        }, { signal: AbortSignal.timeout(8_000) })
        stream.once('error', reject)
        stream.once('response', headers => resolve(Number(headers[constants.HTTP2_HEADER_STATUS])))
        stream.resume()
        stream.end(JSON.stringify(iosPushPayload(destination)))
      })
    } finally { connection.destroy() }
  }
}

export async function createMaisIosPush(
  raw: MaisApnsConfig,
  runtime: (owner: string) => Runtime | undefined,
  isRegisteredSession: (owner: string, digest: string) => boolean,
  report: (error: unknown) => void,
) {
  const config = configSchema.parse(raw)
  const send = apnsSender(config)
  const db = await openPrivateSqlite(config.stateFile)
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS device (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL UNIQUE, session_digest TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS reply_cursor (
        owner TEXT PRIMARY KEY, session_id TEXT NOT NULL, cursor INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS delivery (
        device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL, destination TEXT NOT NULL,
        expires_at INTEGER NOT NULL, retry_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, event_id)
      ) STRICT;
    `)
    return new MaisIosPush(db, runtime, isRegisteredSession, send, report)
  } catch (error) {
    db.close()
    throw error
  }
}

class MaisIosPush {
  private timer?: ReturnType<typeof setInterval>
  private work?: Promise<void>
  private closed = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly runtime: (owner: string) => Runtime | undefined,
    private readonly isRegisteredSession: (owner: string, digest: string) => boolean,
    private readonly send: (token: string, id: string, destination: Destination) => Promise<number>,
    private readonly report: (error: unknown) => void,
  ) {}

  setDevice(owner: string, digest: string, id: string, token: string | null) {
    if (token === null) {
      this.db.prepare('DELETE FROM device WHERE id = ? AND owner = ?').run(id, owner)
      return
    }
    this.db.prepare('DELETE FROM device WHERE token = ? AND id != ?').run(token, id)
    this.db.prepare('DELETE FROM device WHERE id = ? AND (owner != ? OR token != ? OR session_digest != ?)').run(id, owner, token, digest)
    this.db.prepare('INSERT OR IGNORE INTO device (id, owner, token, session_digest) VALUES (?, ?, ?, ?)').run(id, owner, token, digest)
    this.tick()
  }

  revoke(digest: string) {
    this.db.prepare('DELETE FROM device WHERE session_digest = ?').run(digest)
  }

  newTodo(owner: string, taskId: string) {
    this.enqueue(owner, `todo-${taskId}`, 'todos')
    this.tick()
  }

  start() {
    this.timer = setInterval(() => this.tick(), 6_000)
    this.timer.unref()
    this.tick()
  }

  async close() {
    this.closed = true
    clearInterval(this.timer)
    await this.work
    this.db.close()
  }

  private tick() {
    if (this.closed || this.work) return
    this.work = this.poll().catch(this.report).finally(() => { this.work = undefined })
  }

  private enqueue(owner: string, id: string, destination: Destination) {
    this.db.prepare(`
      INSERT OR IGNORE INTO delivery
      SELECT id, ?, ?, ?, 0 FROM device WHERE owner = ?
    `).run(id, destination, Date.now() + 3600_000, owner)
  }

  private async poll() {
    const devices = this.db.prepare('SELECT id, owner, token, session_digest AS sessionDigest FROM device').all() as Device[]
    for (const device of devices) {
      if (!this.isRegisteredSession(device.owner, device.sessionDigest)) {
        this.db.prepare('DELETE FROM device WHERE id = ?').run(device.id)
      }
    }
    const owners = this.db.prepare('SELECT DISTINCT owner FROM device').all() as { owner: string }[]
    this.db.exec('DELETE FROM reply_cursor WHERE NOT EXISTS (SELECT 1 FROM device WHERE device.owner = reply_cursor.owner)')
    for (const { owner } of owners) {
      if (this.closed) return
      try { await this.scanReplies(owner) } catch (error) { this.report(error) }
    }

    this.db.prepare('DELETE FROM delivery WHERE expires_at <= ?').run(Date.now())
    const queued = this.db.prepare(`
      SELECT device.id, owner, token, session_digest AS sessionDigest, event_id AS eventId, destination
      FROM delivery JOIN device ON device.id = device_id
      WHERE retry_at <= ? ORDER BY retry_at LIMIT 50
    `).all(Date.now()) as (Device & { eventId: string; destination: Destination })[]
    await Promise.all(queued.map(async delivery => {
      if (this.closed || !this.isRegisteredSession(delivery.owner, delivery.sessionDigest)) return
      const { id, token, eventId, destination } = delivery
      let status = 0
      try { status = await this.send(token, eventId, destination) } catch (error) { this.report(error) }
      const target = 'device_id = ? AND event_id = ? AND EXISTS (SELECT 1 FROM device WHERE id = ? AND token = ? AND session_digest = ?)'
      const parameters = [id, eventId, id, token, delivery.sessionDigest]
      if (status === 410) this.db.prepare('DELETE FROM device WHERE id = ? AND token = ?').run(id, token)
      else if (status === 200) this.db.prepare(`DELETE FROM delivery WHERE ${target}`).run(...parameters)
      else {
        if (status) this.report(new Error(`APNs rejected a Mais notification (HTTP ${status})`))
        this.db.prepare(`UPDATE delivery SET retry_at = ? WHERE ${target}`).run(Date.now() + 60_000, ...parameters)
      }
    }))
  }

  private async scanReplies(owner: string) {
    const runtime = this.runtime(owner)
    if (!runtime) return
    const local = this.db.prepare('SELECT session_id AS sessionId, cursor FROM reply_cursor WHERE owner = ?')
      .get(owner) as { sessionId: string; cursor: number } | undefined
    const client = new DshNativeClient({ ...runtime, maxBodyBytes: 12_000_000 })
    const signal = AbortSignal.timeout(8_000)
    try {
      const state = await client.call<{ cursor: number }>('session/state', { sessionId: runtime.sessionId }, signal)
      if (!Number.isSafeInteger(state.cursor)) return
      const previousCursor = local?.sessionId === runtime.sessionId ? local.cursor : -1
      if (local?.sessionId === runtime.sessionId && state.cursor === previousCursor) return
      if (local && state.cursor > previousCursor) {
        const page = await client.call<Page>('session/events', {
          address: { kind: 'session', sessionId: runtime.sessionId }, throughSeq: state.cursor, maxMessages: 32,
        }, signal)
        for (const seq of completedReplyCursors(page, previousCursor)) {
          const id = createHash('sha256').update(`${runtime.sessionId}:${seq}`).digest('hex')
          this.enqueue(owner, id, 'chat')
        }
      }
      this.db.prepare('INSERT OR REPLACE INTO reply_cursor (owner, session_id, cursor) VALUES (?, ?, ?)')
        .run(owner, runtime.sessionId, state.cursor)
    } finally { client.close() }
  }
}
