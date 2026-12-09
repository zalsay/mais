import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'

/**
 * Local wake queue: the execution backend of the Muse ACP node now that the
 * A2A task service is retired and Mais is the only task channel.
 *
 * Flow: an ACP prompt is enqueued here; a lightweight poller (the Muse
 * runtime's wake hook) fetches pending items from the localhost control
 * endpoint and wakes the agent; the agent does the work and posts the result
 * back, which settles the ACP prompt. Delivery is at-least-once: a fetched
 * item stays invisible for `visibilityMs`, then becomes pending again if no
 * resolution arrived.
 */

export type WakeResolutionState = 'completed' | 'input-required' | 'failed'

export interface WakeResolution {
  readonly text: string
  readonly state: WakeResolutionState
}

export interface WakeItem {
  readonly id: string
  readonly sessionId: string
  readonly text: string
  readonly enqueuedAt: number
}

interface PendingEntry extends WakeItem {
  deliveredAt?: number
  requiresTaskId?: boolean
  readonly onReply?: (reply: WakeReply) => void
  readonly resolve: (resolution: WakeResolution) => void
  readonly reject: (error: Error) => void
}

interface WakeReply {
  readonly messageId: string
  readonly text: string
}

export interface TranscriptEntry {
  readonly role: 'user' | 'agent'
  readonly text: string
  readonly messageId?: string
}

export class WakeQueue {
  private readonly visibilityMs: number
  private readonly entries = new Map<string, PendingEntry>()
  private readonly transcripts = new Map<string, TranscriptEntry[]>()

  constructor(visibilityMs = 10 * 60 * 1000) {
    this.visibilityMs = visibilityMs
  }

  /** Enqueue a prompt; the returned promise settles when the agent resolves it. */
  enqueue(sessionId: string, text: string, onReply?: (reply: WakeReply) => void): Promise<WakeResolution> {
    this.appendTranscript(sessionId, { role: 'user', text })
    return new Promise<WakeResolution>((resolve, reject) => {
      this.entries.set(sessionId, {
        id: randomUUID(),
        sessionId,
        text,
        enqueuedAt: Date.now(),
        onReply,
        resolve,
        reject,
      })
    })
  }

  /**
   * Items ready to wake the agent for: never delivered, or delivered longer
   * than the visibility window ago without a resolution. Fetching marks them
   * delivered (starts a new visibility window).
   */
  listPending(now = Date.now()): WakeItem[] {
    const ready: WakeItem[] = []
    for (const entry of this.entries.values()) {
      if (entry.deliveredAt === undefined || now - entry.deliveredAt >= this.visibilityMs) {
        entry.deliveredAt = now
        ready.push({
          id: entry.id,
          sessionId: entry.sessionId,
          text: entry.text,
          enqueuedAt: entry.enqueuedAt,
        })
      }
    }
    return ready
  }

  /** Deliver one reply without settling the owning prompt. */
  publish(sessionId: string, taskId: string, text: string): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.id !== taskId) return false
    entry.requiresTaskId = true
    this.recordReply(entry, text, true)
    return true
  }

  /** Settle the current prompt. ID-less callers are kept for legacy single replies. */
  resolve(sessionId: string, resolution: WakeResolution, taskId?: string): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry || (taskId === undefined ? entry.requiresTaskId : entry.id !== taskId)) return false
    this.entries.delete(sessionId)
    this.recordReply(entry, resolution.text, resolution.state !== 'failed')
    entry.resolve(resolution)
    return true
  }

  private recordReply(entry: PendingEntry, text: string, deliver: boolean): void {
    if (!text) return
    const reply = { messageId: randomUUID(), text }
    this.appendTranscript(entry.sessionId, { role: 'agent', ...reply })
    if (deliver) entry.onReply?.(reply)
  }

  /** Drop a pending prompt (ACP cancel / prompt timeout). Returns false if none was pending. */
  cancel(sessionId: string): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    this.entries.delete(sessionId)
    entry.reject(new Error('cancelled'))
    return true
  }

  get size(): number {
    return this.entries.size
  }

  transcript(sessionId: string): readonly TranscriptEntry[] {
    return this.transcripts.get(sessionId) ?? []
  }

  sessionIds(): string[] {
    return [...this.transcripts.keys()]
  }

  private appendTranscript(sessionId: string, entry: TranscriptEntry): void {
    const list = this.transcripts.get(sessionId) ?? []
    list.push(entry)
    this.transcripts.set(sessionId, list)
  }
}

export interface WakeControlServer {
  readonly port: number
  readonly close: () => Promise<void>
}

/**
 * Localhost control endpoint used by the agent runtime:
 *   GET  /pending  -> { items: WakeItem[] }   (marks items delivered)
 *   POST /resolve  -> { sessionId, taskId?, text, state? } sends a reply or settles a prompt
 *   GET  /healthz  -> { status: 'ok', pending: number }
 * Bound to 127.0.0.1 only; callers are the local wake hook and the agent.
 */
export function startWakeControlServer(
  queue: WakeQueue,
  host: string,
  port: number,
): Promise<WakeControlServer> {
  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && req.url === '/healthz') {
      send(200, { status: 'ok', pending: queue.size })
      return
    }
    if (req.method === 'GET' && req.url === '/pending') {
      send(200, { items: queue.listPending() })
      return
    }
    if (req.method === 'POST' && req.url === '/resolve') {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        let parsed: { sessionId?: unknown; taskId?: unknown; text?: unknown; state?: unknown } | null
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed
        } catch {
          send(400, { ok: false, error: 'invalid JSON body' })
          return
        }
        if (typeof parsed?.sessionId !== 'string' || typeof parsed.text !== 'string') {
          send(400, { ok: false, error: 'sessionId and text are required strings' })
          return
        }
        const { sessionId, taskId, text, state = 'completed' } = parsed
        if (taskId !== undefined && (typeof taskId !== 'string' || !taskId)) {
          send(400, { ok: false, error: 'taskId must be a non-empty string' })
          return
        }
        if (state === 'in-progress') {
          if (!taskId || !text.trim()) {
            send(400, { ok: false, error: 'in-progress replies require taskId and non-empty text' })
            return
          }
          const published = queue.publish(sessionId, taskId, text)
          send(published ? 200 : 404, published ? { ok: true } : { ok: false, error: 'no matching pending prompt' })
          return
        }
        if (state !== 'completed' && state !== 'input-required' && state !== 'failed') {
          send(400, { ok: false, error: 'invalid reply state' })
          return
        }
        const settled = queue.resolve(sessionId, { text, state }, taskId)
        send(settled ? 200 : 404, settled ? { ok: true } : { ok: false, error: 'no matching pending prompt' })
      })
      return
    }
    send(404, { ok: false, error: 'not found' })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address ? address.port : port,
        close: () => new Promise<void>(done => server.close(() => done())),
      })
    })
  })
}
