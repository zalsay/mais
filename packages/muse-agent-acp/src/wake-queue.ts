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
  readonly resolve: (resolution: WakeResolution) => void
  readonly reject: (error: Error) => void
}

export interface TranscriptEntry {
  readonly role: 'user' | 'agent'
  readonly text: string
}

export class WakeQueue {
  private readonly visibilityMs: number
  private readonly entries = new Map<string, PendingEntry>()
  private readonly transcripts = new Map<string, TranscriptEntry[]>()

  constructor(visibilityMs = 10 * 60 * 1000) {
    this.visibilityMs = visibilityMs
  }

  /** Enqueue a prompt; the returned promise settles when the agent resolves it. */
  enqueue(sessionId: string, text: string): Promise<WakeResolution> {
    this.appendTranscript(sessionId, { role: 'user', text })
    return new Promise<WakeResolution>((resolve, reject) => {
      this.entries.set(sessionId, {
        id: randomUUID(),
        sessionId,
        text,
        enqueuedAt: Date.now(),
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

  /** Settle a pending prompt with the agent's answer. Returns false if none was pending. */
  resolve(sessionId: string, resolution: WakeResolution): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry) return false
    this.entries.delete(sessionId)
    this.appendTranscript(sessionId, { role: 'agent', text: resolution.text })
    entry.resolve(resolution)
    return true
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
 *   POST /resolve  -> { sessionId, text, state? } settles a prompt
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
        let parsed: { sessionId?: unknown; text?: unknown; state?: unknown }
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed
        } catch {
          send(400, { ok: false, error: 'invalid JSON body' })
          return
        }
        if (typeof parsed.sessionId !== 'string' || typeof parsed.text !== 'string') {
          send(400, { ok: false, error: 'sessionId and text are required strings' })
          return
        }
        const state: WakeResolutionState =
          parsed.state === 'input-required' || parsed.state === 'failed' ? parsed.state : 'completed'
        const settled = queue.resolve(parsed.sessionId, { text: parsed.text, state })
        send(settled ? 200 : 404, settled ? { ok: true } : { ok: false, error: 'no pending prompt for session' })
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
