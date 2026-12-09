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
  type StopReason,
} from '@agentclientprotocol/sdk'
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
  cancelRequested: boolean
  readonly resolve: (reason: StopReason) => void
  readonly reject: (error: Error) => void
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
 * Disconnecting the Hub never cancels a queued prompt — the agent keeps
 * working, exactly like dsh nodes.
 */
export function createMuseAcpAgent(deps: MuseAgentDeps): (conn: AgentSideConnection) => AcpAgent {
  const promptTimeoutMs = deps.promptTimeoutMs ?? 30 * 60 * 1000
  const sessions = new Map<string, SessionRecord>()
  const inflight = new Map<string, InflightPrompt>()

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

  return (conn: AgentSideConnection): AcpAgent => {
    const ownedInflight = new Set<string>()

    const settleInflight = (sessionId: string, reason: StopReason): void => {
      const entry = inflight.get(sessionId)
      if (!entry) return
      inflight.delete(sessionId)
      ownedInflight.delete(sessionId)
      entry.resolve(reason)
    }

    const rejectInflight = (sessionId: string, error: Error): void => {
      const entry = inflight.get(sessionId)
      if (!entry) return
      inflight.delete(sessionId)
      ownedInflight.delete(sessionId)
      entry.reject(error)
    }

    const emitText = async (sessionId: string, text: string, messageId: string, isActive: () => boolean): Promise<void> => {
      for (const chunk of chunkText(text)) {
        if (!isActive()) return
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId,
            content: { type: 'text', text: chunk },
          },
        })
      }
    }

    const runPrompt = async (sessionId: string, text: string): Promise<void> => {
      const entry = inflight.get(sessionId)
      if (!entry) return
      const isActive = () => inflight.get(sessionId) === entry && !entry.cancelRequested
      const timeout = setTimeout(() => {
        if (!isActive()) return
        deps.queue.cancel(sessionId)
        rejectInflight(
          sessionId,
          RequestError.internalError(undefined, `Muse prompt did not settle within ${promptTimeoutMs}ms`),
        )
      }, promptTimeoutMs)
      try {
        let outbound = Promise.resolve()
        const resolution = await deps.queue.enqueue(sessionId, text, reply => {
          // HTTP calls may overlap; finish all accepted replies before end_turn.
          outbound = outbound.then(() => emitText(sessionId, reply.text, reply.messageId, isActive)).catch(() => undefined)
        })
        await outbound
        if (!isActive()) return
        if (resolution.state === 'failed') {
          rejectInflight(
            sessionId,
            RequestError.internalError(undefined, resolution.text || 'the agent reported a failure'),
          )
          return
        }
        const record = sessions.get(sessionId)
        if (record) record.updatedAt = Date.now()
        settleInflight(sessionId, 'end_turn')
      } catch (error) {
        if (inflight.get(sessionId) !== entry) return
        if (entry.cancelRequested || (error instanceof Error && error.message === 'cancelled')) {
          settleInflight(sessionId, 'cancelled')
          return
        }
        rejectInflight(sessionId, error instanceof Error ? error : new Error(String(error)))
      } finally {
        clearTimeout(timeout)
      }
    }

    queueMicrotask(() => {
      void conn.closed.finally(() => {
        // Transport went away: settle only this connection's prompt promises.
        // Queued prompts are dropped too — without a client there is nobody
        // to deliver the answer to.
        for (const sessionId of [...ownedInflight]) {
          deps.queue.cancel(sessionId)
          settleInflight(sessionId, 'cancelled')
        }
      })
    })

    return {
      async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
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
        if (inflight.has(params.sessionId)) {
          deps.queue.cancel(params.sessionId)
          settleInflight(params.sessionId, 'cancelled')
        }
        sessions.delete(params.sessionId)
        return {}
      },

      async prompt(params: PromptRequest): Promise<PromptResponse> {
        const record = sessions.get(params.sessionId)
        if (!record) {
          throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`)
        }
        if (inflight.has(params.sessionId)) {
          throw RequestError.invalidParams(undefined, `Session ${params.sessionId} already has a prompt in flight`)
        }
        const text = promptBlocksToText(params.prompt)
        if (!text.trim()) {
          throw RequestError.invalidParams(undefined, 'Prompt contains no supported content blocks')
        }
        if (!record.title) {
          record.title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || null
          if (record.title) {
            await conn.sessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'session_info_update', title: record.title },
            }).catch(() => undefined)
          }
        }
        record.updatedAt = Date.now()

        return new Promise<PromptResponse>((resolve, reject) => {
          inflight.set(params.sessionId, {
            cancelRequested: false,
            resolve: stopReason => resolve({ stopReason }),
            reject,
          })
          ownedInflight.add(params.sessionId)
          void runPrompt(params.sessionId, text)
        })
      },

      async cancel(params: CancelNotification): Promise<void> {
        const entry = inflight.get(params.sessionId)
        if (!entry) return
        entry.cancelRequested = true
        deps.queue.cancel(params.sessionId)
        settleInflight(params.sessionId, 'cancelled')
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
