import { createServer, type Server } from 'node:http'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { NodePromptStatus } from '@dsh-hub/protocol'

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
  onReply?: (reply: WakeReply) => void
  readonly waiters: Array<{
    resolve: (resolution: WakeResolution) => void
    reject: (error: Error) => void
  }>
}

export interface WakeReply {
  readonly messageId: string
  readonly text: string
}

export interface TranscriptEntry {
  readonly role: 'user' | 'agent'
  readonly text: string
  readonly messageId?: string
  /** Set only for messages posted via postProactive (not prompt replies). */
  readonly proactive?: boolean
}

interface PersistedEntry {
  readonly id: string
  readonly sessionId: string
  readonly text: string
  readonly enqueuedAt: number
  readonly requiresTaskId?: boolean
}

interface PersistedState {
  readonly entries: PersistedEntry[]
  readonly transcripts: Array<[string, TranscriptEntry[]]>
  readonly proactiveSessionId?: string
  readonly proactiveAcked?: number
  readonly completed?: Array<[string, NodePromptStatus]>
}

const MAX_COMPLETED_IDS = 200

export class WakeQueue {
  private readonly visibilityMs: number
  private readonly stateFile?: string
  private readonly entries = new Map<string, PendingEntry>()
  private readonly completed = new Map<string, NodePromptStatus>()
  private readonly transcripts = new Map<string, TranscriptEntry[]>()
  /**
   * Replies for prompts restored from disk (their ACP connection died with
   * the old process) are routed here so the agent can still emit them on
   * whatever connection is live now.
   */
  detachedReplySink?: (sessionId: string, reply: WakeReply) => void
  /**
   * Proactive messages the node itself initiates (see postProactive) are
   * routed here so the agent can emit them on the live connection.
   */
  onProactive?: (sessionId: string, text: string) => void
  private proactiveSessionId?: string
  private proactiveAcked = 0

  constructor(visibilityMs = 10 * 60 * 1000, stateFile?: string) {
    this.visibilityMs = visibilityMs
    this.stateFile = stateFile
    if (stateFile) this.restore()
  }

  private restore(): void {
    try {
      if (!this.stateFile || !existsSync(this.stateFile)) return
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as PersistedState
      if (typeof parsed.proactiveSessionId === 'string' && parsed.proactiveSessionId) {
        this.proactiveSessionId = parsed.proactiveSessionId
      }
      if (typeof parsed.proactiveAcked === 'number' && parsed.proactiveAcked > 0) {
        this.proactiveAcked = parsed.proactiveAcked
      }
      for (const [sessionId, entries] of parsed.transcripts ?? []) {
        this.transcripts.set(sessionId, [...entries])
      }
      for (const [id, status] of parsed.completed ?? []) {
        if (typeof id === 'string' && (status === 'completed' || status === 'cancelled' || status === 'failed')) {
          this.completed.set(id, status)
        }
      }
      for (const entry of parsed.entries ?? []) {
        this.entries.set(entry.id, {
          ...entry,
          // No ACP promise survives a restart: replies go to the detached
          // sink instead, and the item is immediately pending again.
          onReply: (reply) => this.detachedReplySink?.(entry.sessionId, reply),
          waiters: [],
        })
      }
    } catch {
      // A corrupt state file must never stop the node from starting.
    }
  }

  private save(): void {
    if (!this.stateFile) return
    try {
      const state: PersistedState = {
        entries: [...this.entries.values()].map(entry => ({
          id: entry.id,
          sessionId: entry.sessionId,
          text: entry.text,
          enqueuedAt: entry.enqueuedAt,
          requiresTaskId: entry.requiresTaskId,
        })),
        transcripts: [...this.transcripts.entries()],
        proactiveSessionId: this.proactiveSessionId,
        proactiveAcked: this.proactiveAcked,
        completed: [...this.completed.entries()],
      }
      const tmp = `${this.stateFile}.tmp`
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, this.stateFile)
    } catch {
      // Persistence is best-effort; the in-memory queue keeps working.
    }
  }

  /**
   * The dedicated session this node speaks in unprompted. Created once and
   * persisted, so proactive messages accumulate in one place and the Hub
   * can list and replay the session like any other.
   */
  ensureProactiveSession(): string {
    if (!this.proactiveSessionId) {
      this.proactiveSessionId = randomUUID()
      if (!this.transcripts.has(this.proactiveSessionId)) {
        this.transcripts.set(this.proactiveSessionId, [])
      }
      this.save()
    }
    return this.proactiveSessionId
  }

  get proactiveSession(): string | undefined {
    return this.proactiveSessionId
  }

  /**
   * Record a proactive (node-initiated) message in the dedicated session
   * and hand it to the agent for emission. The transcript entry is saved
   * first, so the message survives a restart even if it cannot be emitted
   * right now; the agent buffers the emission until a connection is live.
   */
  postProactive(text: string): string {
    const sessionId = this.ensureProactiveSession()
    this.appendTranscript(sessionId, { role: 'agent', text, proactive: true })
    this.onProactive?.(sessionId, text)
    return sessionId
  }

  /**
   * Proactive messages recorded but not yet confirmed emitted. Emission is
   * acknowledged per message (ackProactive) only after the agent actually
   * sent it, so a message posted while disconnected — or lost with an
   * in-memory buffer in a process restart — is re-emitted on the next
   * connection instead of being silently dropped.
   */
  unackedProactive(): string[] {
    if (!this.proactiveSessionId) return []
    const agentTexts = (this.transcripts.get(this.proactiveSessionId) ?? [])
      .filter(entry => entry.role === 'agent' && entry.proactive === true)
      .map(entry => entry.text)
    return agentTexts.slice(this.proactiveAcked)
  }

  ackProactive(count: number): void {
    if (count <= 0) return
    this.proactiveAcked += count
    this.save()
  }

  /**
   * Enqueue a prompt; the returned promise settles when the agent resolves it.
   * When `promptId` is supplied, repeated delivery of the same id joins the
   * existing entry instead of enqueuing a duplicate.
   */
  enqueue(
    sessionId: string,
    text: string,
    onReply?: (reply: WakeReply) => void,
    promptId?: string,
  ): Promise<WakeResolution> {
    const id = promptId ?? randomUUID()
    const existing = this.entries.get(id)
    if (existing) {
      if (existing.sessionId !== sessionId) {
        return Promise.reject(new Error(`Prompt ${id} belongs to another session`))
      }
      if (existing.text !== text) {
        return Promise.reject(new Error(`Prompt ${id} already exists with different text`))
      }
      if (onReply && !existing.onReply) existing.onReply = onReply
      return new Promise<WakeResolution>((resolve, reject) => {
        existing.waiters.push({ resolve, reject })
      })
    }
    const completed = this.completed.get(id)
    if (completed) {
      return Promise.resolve({ text: '', state: completed === 'failed' ? 'failed' : 'completed' })
    }
    this.appendTranscript(sessionId, { role: 'user', text })
    return new Promise<WakeResolution>((resolve, reject) => {
      this.entries.set(id, {
        id,
        sessionId,
        text,
        enqueuedAt: Date.now(),
        onReply,
        waiters: [{ resolve, reject }],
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
    const seenSessions = new Set<string>()
    for (const entry of this.entries.values()) {
      if (seenSessions.has(entry.sessionId)) continue
      seenSessions.add(entry.sessionId)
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
    if (ready.length > 0) this.save()
    return ready
  }

  /** Deliver one reply without settling the owning prompt. */
  publish(sessionId: string, taskId: string, text: string): boolean {
    const entry = this.entries.get(taskId)
    if (!entry || entry.sessionId !== sessionId) return false
    entry.requiresTaskId = true
    this.recordReply(entry, text, true)
    return true
  }

  /** Settle the current prompt. ID-less callers are kept for legacy single replies. */
  resolve(sessionId: string, resolution: WakeResolution, taskId?: string): boolean {
    const entry = taskId !== undefined ? this.entries.get(taskId) : this.oldestForSession(sessionId)
    if (!entry || entry.sessionId !== sessionId) return false
    if (taskId === undefined && entry.requiresTaskId) return false
    this.entries.delete(entry.id)
    this.markCompleted(entry.id, resolution.state === 'failed' ? 'failed' : 'completed')
    this.recordReply(entry, resolution.text, resolution.state !== 'failed')
    this.save()
    for (const waiter of entry.waiters) waiter.resolve(resolution)
    return true
  }

  private recordReply(entry: PendingEntry, text: string, deliver: boolean): void {
    if (!text) return
    const reply = { messageId: randomUUID(), text }
    this.appendTranscript(entry.sessionId, { role: 'agent', ...reply })
    if (deliver) entry.onReply?.(reply)
  }

  /** Drop a pending prompt (ACP cancel / prompt timeout). Returns false if none was pending. */
  cancel(sessionId: string, taskId?: string): boolean {
    const entry = taskId !== undefined ? this.entries.get(taskId) : this.oldestForSession(sessionId)
    if (!entry || entry.sessionId !== sessionId) return false
    this.entries.delete(entry.id)
    this.markCompleted(entry.id, 'cancelled')
    this.save()
    for (const waiter of entry.waiters) waiter.reject(new Error('cancelled'))
    return true
  }

  completedStatus(promptId: string): NodePromptStatus | undefined {
    return this.completed.get(promptId)
  }

  private oldestForSession(sessionId: string): PendingEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) return entry
    }
    return undefined
  }

  private markCompleted(id: string, status: NodePromptStatus): void {
    this.completed.delete(id)
    this.completed.set(id, status)
    while (this.completed.size > MAX_COMPLETED_IDS) {
      const oldest = this.completed.keys().next().value
      if (oldest === undefined) break
      this.completed.delete(oldest)
    }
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
    this.save()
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
    if (req.method === 'POST' && req.url === '/proactive') {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        let parsed: { text?: unknown } | null
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed
        } catch {
          send(400, { ok: false, error: 'invalid JSON body' })
          return
        }
        if (typeof parsed?.text !== 'string' || !parsed.text.trim()) {
          send(400, { ok: false, error: 'text is required' })
          return
        }
        const sessionId = queue.postProactive(parsed.text)
        send(200, { ok: true, sessionId })
      })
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
