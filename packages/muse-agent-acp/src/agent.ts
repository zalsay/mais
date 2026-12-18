import { randomUUID } from 'node:crypto'
import {
  PROTOCOL_VERSION,
  RequestError,
  type Agent as AcpAgent,
  type AgentSideConnection,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type CancelNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ContentBlock,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type SessionNotification,
  type StopReason,
} from '@agentclientprotocol/sdk'
import {
  PROMPT_OUTBOX_META_KEY,
  PROMPT_OUTBOX_METHODS,
  type NodePromptAck,
  type NodePendingPrompt,
  type NodePromptStatus,
} from '@dsh-hub/protocol'
import type { WakeQueue } from './wake-queue.js'
import { museNodeVersion } from './version.js'

export interface MuseAgentLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface MuseAgentDeps {
  readonly queue: WakeQueue
  readonly nodeId: string
  readonly displayName: string
  readonly logger: MuseAgentLogger
  /** Max time a single prompt waits for the agent to resolve it (default 30 min). */
  readonly promptTimeoutMs?: number
}

interface SessionRecord {
  readonly sessionId: string
  readonly cwd: string
  title: string | null
  updatedAt: number
}

interface InflightPrompt {
  readonly id: string
  /** Hub outbox prompt id; only prompts delivered by the Hub are acknowledged. */
  readonly promptId?: string
  readonly sessionId: string
  readonly text: string
  cancelRequested: boolean
  readonly waiters: Array<{
    resolve: (reason: StopReason) => void
    reject: (error: Error) => void
  }>
}

const CHUNK_CHARS = 4000

function chunkText(text: string): string[] {
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += CHUNK_CHARS) {
    chunks.push(text.slice(i, i + CHUNK_CHARS))
  }
  return chunks.length > 0 ? chunks : ['']
}

/** Flatten ACP prompt content blocks into plain text for the agent. */
export function promptBlocksToText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text)
    } else if (block.type === 'resource_link') {
      parts.push(`[resource_link name=${block.name || block.uri} uri=${block.uri}]`)
    } else if (block.type === 'resource') {
      if ('text' in block.resource && typeof block.resource.text === 'string') {
        parts.push(block.resource.text)
      } else {
        parts.push('[embedded resource: non-text content omitted]')
      }
    } else if (block.type === 'image') {
      parts.push('[image omitted: the Muse agent accepts text prompts only]')
    } else if (block.type === 'audio') {
      parts.push('[audio omitted: the Muse agent accepts text prompts only]')
    }
  }
  return parts.join('\n')
}

/**
 * Create the ACP Agent factory for the Muse node.
 *
 * Prompts land in the local wake queue; the Muse runtime's wake hook picks
 * them up, the agent does the work and posts the resolution back, and the
 * reply is streamed to the client as `agent_message_chunk` updates.
 *
 * The tunnel is treated as unreliable on purpose: a disconnect never
 * cancels a queued prompt. Replies are emitted on whichever connection is
 * live when they are ready (and buffered while none is), so a Hub restart
 * or a tunnel flap mid-task costs a reconnect, not the user's message.
 * A prompt the Hub re-sends after reconnecting joins the in-flight turn
 * instead of starting the task twice.
 */
export function createMuseAcpAgent(deps: MuseAgentDeps): (conn: AgentSideConnection) => AcpAgent {
  const promptTimeoutMs = deps.promptTimeoutMs ?? 30 * 60 * 1000
  const sessions = new Map<string, SessionRecord>()
  const inflight = new Map<string, InflightPrompt>()
  const sessionPrompts = new Map<string, string[]>()

  // The connection replies are currently emitted on. Replaced on every new
  // connection; cleared when it closes. Replies ready while no connection
  // is live wait in outboundBuffer and flush on the next initialize.
  let liveConn: AgentSideConnection | null = null
  const outboundBuffer: Array<{ sessionId: string; update: SessionNotification['update'] }> = []

  const sendUpdate = async (sessionId: string, update: SessionNotification['update']): Promise<void> => {
    const target = liveConn
    if (!target) {
      outboundBuffer.push({ sessionId, update })
      return
    }
    try {
      await target.sessionUpdate({ sessionId, update })
    } catch {
      outboundBuffer.push({ sessionId, update })
    }
  }

  const flushOutbound = async (): Promise<void> => {
    while (outboundBuffer.length > 0 && liveConn) {
      const next = outboundBuffer[0]!
      try {
        await liveConn.sessionUpdate(next)
        outboundBuffer.shift()
      } catch {
        return
      }
    }
  }

  const emitReply = async (
    sessionId: string,
    text: string,
    messageId: string,
    shouldContinue: () => boolean = () => true,
  ): Promise<void> => {
    for (const chunk of chunkText(text)) {
      if (!shouldContinue()) return
      await sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text: chunk },
      })
    }
  }

  // Prompts restored from the on-disk queue have no ACP caller left; their
  // replies are simply emitted on the live connection like any other.
  deps.queue.detachedReplySink = (sessionId, reply) => {
    void emitReply(sessionId, reply.text, reply.messageId)
  }

  const ensureSession = (sessionId: string, cwd?: string): SessionRecord => {
    let record = sessions.get(sessionId)
    if (!record) {
      record = {
        sessionId,
        cwd: cwd ?? process.cwd(),
        title: null,
        updatedAt: Date.now(),
      }
      sessions.set(sessionId, record)
    }
    return record
  }

  const addInflight = (entry: InflightPrompt): void => {
    inflight.set(entry.id, entry)
    const list = sessionPrompts.get(entry.sessionId) ?? []
    list.push(entry.id)
    sessionPrompts.set(entry.sessionId, list)
  }

  const removeInflight = (entry: InflightPrompt): void => {
    if (inflight.get(entry.id) === entry) inflight.delete(entry.id)
    const list = sessionPrompts.get(entry.sessionId)
    if (!list) return
    const index = list.indexOf(entry.id)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) sessionPrompts.delete(entry.sessionId)
  }

  const settleEntry = (entry: InflightPrompt, reason: StopReason): void => {
    if (inflight.get(entry.id) !== entry) return
    removeInflight(entry)
    for (const waiter of entry.waiters) waiter.resolve(reason)
  }

  const rejectEntry = (entry: InflightPrompt, error: Error): void => {
    if (inflight.get(entry.id) !== entry) return
    removeInflight(entry)
    for (const waiter of entry.waiters) waiter.reject(error)
  }

  const sendAck = async (
    conn: AgentSideConnection | null,
    promptId: string | undefined,
    status: NodePromptStatus,
  ): Promise<void> => {
    if (!conn || !promptId) return
    try {
      const ack: NodePromptAck = { promptId, status }
      await conn.request<{ ok?: boolean }, NodePromptAck>(PROMPT_OUTBOX_METHODS.ack, ack)
    } catch {
      // The Hub retains the prompt; the next pull re-acknowledges it.
    }
  }

  // Restore the session directory once from the transcripts loaded by the queue.
  for (const sessionId of deps.queue.sessionIds()) {
    const record = ensureSession(sessionId)
    if (sessionId === deps.queue.proactiveSession) record.title = '主动消息'
  }

  // Proactive messages live in a dedicated session the node itself speaks
  // in, created lazily on the first post so idle nodes list no extra
  // session. Emission is acknowledged per message in the queue only after
  // the send actually succeeded, so messages posted while disconnected —
  // or buffered when the process died — are re-emitted on the next
  // connection instead of being silently dropped.
  let proactiveFlushing = false
  const flushProactive = async (): Promise<void> => {
    if (proactiveFlushing) return
    const conn = liveConn
    const sessionId = deps.queue.proactiveSession
    if (!conn || !sessionId) return
    proactiveFlushing = true
    try {
      const record = ensureSession(sessionId)
      if (!record.title) record.title = '主动消息'
      for (const text of deps.queue.unackedProactive()) {
        if (liveConn !== conn) break
        const messageId = randomUUID()
        for (const chunk of chunkText(text)) {
          await conn.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId,
              content: { type: 'text', text: chunk },
            },
          })
        }
        record.updatedAt = Date.now()
        deps.queue.ackProactive(1)
      }
    } catch {
      // Unacked messages stay in the queue and retry on the next flush.
    } finally {
      proactiveFlushing = false
    }
  }
  deps.queue.onProactive = () => { void flushProactive() }

  return (conn: AgentSideConnection): AcpAgent => {
    liveConn = conn
    // `conn.closed` cannot be touched yet: the SDK calls this factory
    // while the connection object is still being constructed.
    queueMicrotask(() => {
      void conn.closed.finally(() => {
        if (liveConn === conn) liveConn = null
        // Nothing else: queued prompts and in-flight turns survive the
        // disconnect and deliver on the next connection (see factory docs).
      })
    })

    const runPrompt = async (entry: InflightPrompt): Promise<void> => {
      const isActive = () => inflight.get(entry.id) === entry && !entry.cancelRequested
      let status: NodePromptStatus = 'completed'
      const timeout = setTimeout(() => {
        if (!isActive()) return
        status = 'failed'
        deps.queue.cancel(entry.sessionId, entry.id)
        rejectEntry(
          entry,
          RequestError.internalError(undefined, `Muse prompt did not settle within ${promptTimeoutMs}ms`),
        )
      }, promptTimeoutMs)
      try {
        let outbound = Promise.resolve()
        const resolutionPromise = deps.queue.enqueue(entry.sessionId, entry.text, reply => {
          // HTTP calls may overlap; finish all accepted replies before end_turn.
          outbound = outbound
            .then(() => emitReply(entry.sessionId, reply.text, reply.messageId, isActive))
            .catch(() => undefined)
        }, entry.id)
        const record = sessions.get(entry.sessionId)
        if (record) {
          if (!record.title) {
            record.title = entry.text.replace(/\s+/g, ' ').trim().slice(0, 60) || null
            if (record.title) {
              await liveConn?.sessionUpdate({
                sessionId: entry.sessionId,
                update: { sessionUpdate: 'session_info_update', title: record.title },
              }).catch(() => undefined)
            }
          }
          record.updatedAt = Date.now()
        }
        const resolution = await resolutionPromise
        await outbound
        if (!isActive()) return
        if (resolution.state === 'failed') {
          status = 'failed'
          rejectEntry(
            entry,
            RequestError.internalError(undefined, resolution.text || 'the agent reported a failure'),
          )
          return
        }
        const updated = sessions.get(entry.sessionId)
        if (updated) updated.updatedAt = Date.now()
        settleEntry(entry, 'end_turn')
      } catch (error) {
        if (inflight.get(entry.id) !== entry) return
        if (entry.cancelRequested || (error instanceof Error && error.message === 'cancelled')) {
          settleEntry(entry, 'cancelled')
          return
        }
        status = 'failed'
        rejectEntry(entry, error instanceof Error ? error : new Error(String(error)))
      } finally {
        clearTimeout(timeout)
        if (entry.promptId) {
          void sendAck(liveConn, entry.promptId, entry.cancelRequested ? 'cancelled' : status)
        }
      }
    }

    let pullInFlight = false
    let pullQueued = false

    const enqueueOutboxPrompt = (prompt: NodePendingPrompt): void => {
      if (inflight.has(prompt.promptId)) return
      const completed = deps.queue.completedStatus(prompt.promptId)
      if (completed) {
        void sendAck(conn, prompt.promptId, completed)
        return
      }
      ensureSession(prompt.sessionId)
      const entry: InflightPrompt = {
        id: prompt.promptId,
        promptId: prompt.promptId,
        sessionId: prompt.sessionId,
        text: prompt.text,
        cancelRequested: false,
        waiters: [],
      }
      addInflight(entry)
      void runPrompt(entry)
    }

    const pullPending = async (): Promise<void> => {
      if (conn !== liveConn || typeof conn.request !== 'function') return
      if (pullInFlight) {
        pullQueued = true
        return
      }
      pullInFlight = true
      try {
        do {
          pullQueued = false
          const res = await conn.request<{ prompts?: NodePendingPrompt[] }, Record<string, never>>(
            PROMPT_OUTBOX_METHODS.pending,
            {},
          )
          if (conn !== liveConn) return
          for (const prompt of res?.prompts ?? []) {
            if (!prompt
              || typeof prompt.promptId !== 'string'
              || typeof prompt.sessionId !== 'string'
              || typeof prompt.text !== 'string') continue
            enqueueOutboxPrompt(prompt)
          }
        } while (pullQueued && conn === liveConn)
      } catch {
        // The next reconnect retries the pull.
      } finally {
        pullInFlight = false
      }
    }

    return {
      async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
        void flushOutbound()
        void flushProactive()
        setTimeout(() => { void pullPending() }, 0)
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: {
            name: 'muse-agent-acp',
            title: deps.displayName,
            version: museNodeVersion,
          },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: false,
              audio: false,
              embeddedContext: false,
            },
            sessionCapabilities: {
              list: {},
              resume: {},
              close: {},
            },
            // No `_meta.dsh`: this is a pure ACP node. The Hub forwards its
            // session/update notifications to the Web UI on the 'acp' channel.
            _meta: {
              [PROMPT_OUTBOX_META_KEY]: { version: 1 },
            },
          },
          authMethods: [],
        }
      },

      async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
        return {}
      },

      async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
        const sessionId = randomUUID()
        ensureSession(sessionId, params.cwd)
        deps.logger.info(`muse-agent-acp new session ${sessionId} (node ${deps.nodeId})`)
        return { sessionId }
      },

      async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
        const all = [...sessions.values()]
          .filter(record => !params.cwd || record.cwd === params.cwd)
          .sort((a, b) => b.updatedAt - a.updatedAt)
        return {
          sessions: all.map(record => ({
            sessionId: record.sessionId,
            cwd: record.cwd,
            title: record.title,
            updatedAt: new Date(record.updatedAt).toISOString(),
          })),
        }
      },

      async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
        const record = ensureSession(params.sessionId, params.cwd)
        record.updatedAt = Date.now()
        // Replay the wake queue's per-session transcript (user/agent texts).
        // A fresh (or already forgotten) session simply replays nothing.
        for (const entry of deps.queue.transcript(params.sessionId)) {
          if (!entry.text) continue
          await conn.sessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: entry.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
              ...(entry.messageId ? { messageId: entry.messageId } : {}),
              content: { type: 'text', text: entry.text },
            },
          })
        }
        return {}
      },

      async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
        const record = ensureSession(params.sessionId, params.cwd)
        record.updatedAt = Date.now()
        return {}
      },

      async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
        for (const id of [...(sessionPrompts.get(params.sessionId) ?? [])]) {
          const entry = inflight.get(id)
          if (!entry) continue
          entry.cancelRequested = true
          deps.queue.cancel(params.sessionId, entry.id)
          settleEntry(entry, 'cancelled')
        }
        sessions.delete(params.sessionId)
        return {}
      },

      async prompt(params: PromptRequest): Promise<PromptResponse> {
        if (!sessions.has(params.sessionId)) {
          throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`)
        }
        const text = promptBlocksToText(params.prompt)
        if (!text.trim()) {
          throw RequestError.invalidParams(undefined, 'Prompt contains no supported content blocks')
        }
        const meta = params._meta?.[PROMPT_OUTBOX_META_KEY] as { promptId?: unknown } | undefined
        const hubPromptId = typeof meta?.promptId === 'string' && meta.promptId ? meta.promptId : undefined
        const id = hubPromptId ?? randomUUID()
        const existing = inflight.get(id)
        if (existing) {
          if (existing.sessionId !== params.sessionId) {
            throw RequestError.invalidParams(undefined, `Prompt ${id} belongs to another session`)
          }
          if (existing.text !== text) {
            throw RequestError.invalidParams(undefined, `Prompt ${id} already exists with different text`)
          }
          return new Promise<PromptResponse>((resolve, reject) => {
            existing.waiters.push({
              resolve: stopReason => resolve({ stopReason }),
              reject,
            })
          })
        }
        const completed = deps.queue.completedStatus(id)
        if (completed) {
          if (hubPromptId) void sendAck(conn, hubPromptId, completed)
          if (completed === 'failed') {
            throw RequestError.internalError(undefined, 'Prompt already failed')
          }
          return { stopReason: completed === 'cancelled' ? 'cancelled' : 'end_turn' }
        }
        if ((sessionPrompts.get(params.sessionId)?.length ?? 0) > 0) {
          throw RequestError.invalidParams(undefined, `Session ${params.sessionId} already has a prompt in flight`)
        }

        return new Promise<PromptResponse>((resolve, reject) => {
          const entry: InflightPrompt = {
            id,
            ...(hubPromptId ? { promptId: hubPromptId } : {}),
            sessionId: params.sessionId,
            text,
            cancelRequested: false,
            waiters: [{ resolve: stopReason => resolve({ stopReason }), reject }],
          }
          addInflight(entry)
          void runPrompt(entry)
        })
      },

      async cancel(params: CancelNotification): Promise<void> {
        const id = sessionPrompts.get(params.sessionId)?.[0]
        const entry = id === undefined ? undefined : inflight.get(id)
        if (!entry) return
        entry.cancelRequested = true
        deps.queue.cancel(params.sessionId, entry.id)
        settleEntry(entry, 'cancelled')
      },

      async setSessionMode(_params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
        throw RequestError.invalidParams(undefined, 'The Muse node does not support session modes')
      },

      async setSessionConfigOption(_params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
        throw RequestError.invalidParams(undefined, 'The Muse node does not support session config options')
      },

      async extMethod(method: string, _params: Record<string, unknown>): Promise<Record<string, unknown>> {
        throw RequestError.methodNotFound(method)
      },

      async extNotification(_method: string, _params: Record<string, unknown>): Promise<void> {
        // Reserved for future one-way client -> node signals
      },
    }
  }
}
