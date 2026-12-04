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
import { extractTaskText, type A2aClient, type A2aTask } from './a2a-client.js'
import { museNodeVersion } from './version.js'

export interface MuseAgentLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface MuseAgentDeps {
  readonly a2a: Pick<A2aClient, 'sendMessage' | 'getTask' | 'cancelTask' | 'listTasks'>
  readonly nodeId: string
  readonly displayName: string
  readonly logger: MuseAgentLogger
  /** Poll interval for A2A task state while a prompt is in flight (default 2000). */
  readonly pollIntervalMs?: number
  /** Max time a single prompt waits for the A2A task to settle (default 30 min). */
  readonly promptTimeoutMs?: number
}

interface SessionRecord {
  readonly sessionId: string
  readonly cwd: string
  title: string | null
  updatedAt: number
}

interface InflightPrompt {
  taskId?: string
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

/** Flatten ACP prompt content blocks into the plain text the A2A service accepts. */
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
      parts.push('[image omitted: the Muse A2A service accepts text only]')
    } else if (block.type === 'audio') {
      parts.push('[audio omitted: the Muse A2A service accepts text only]')
    }
  }
  return parts.join('\n')
}

/**
 * Create the ACP Agent factory for the Muse node.
 *
 * Each ACP session maps 1:1 onto an A2A contextId (sessionId === contextId),
 * so sessions survive Hub reconnects and can be re-attached after a bridge
 * restart as long as the caller still knows the session id. A prompt becomes
 * an A2A task; the bridge polls the task and streams the agent's reply back
 * as `agent_message_chunk` updates. Disconnecting the Hub never cancels the
 * underlying A2A task — the agent keeps working, exactly like dsh nodes.
 */
export function createMuseAcpAgent(deps: MuseAgentDeps): (conn: AgentSideConnection) => AcpAgent {
  const pollIntervalMs = deps.pollIntervalMs ?? 2000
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

    const emitText = async (sessionId: string, text: string): Promise<void> => {
      for (const chunk of chunkText(text)) {
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: chunk },
          },
        })
      }
    }

    const runPrompt = async (sessionId: string, text: string): Promise<void> => {
      const entry = inflight.get(sessionId)
      if (!entry) return
      let task: A2aTask
      try {
        task = await deps.a2a.sendMessage(text, sessionId)
      } catch (error) {
        rejectInflight(sessionId, error instanceof Error ? error : new Error(String(error)))
        return
      }
      entry.taskId = task.id
      if (entry.cancelRequested) {
        await deps.a2a.cancelTask(task.id).catch(() => undefined)
        settleInflight(sessionId, 'cancelled')
        return
      }

      const deadline = Date.now() + promptTimeoutMs
      for (;;) {
        if (entry.cancelRequested) {
          settleInflight(sessionId, 'cancelled')
          return
        }
        if (Date.now() > deadline) {
          await deps.a2a.cancelTask(task.id).catch(() => undefined)
          rejectInflight(
            sessionId,
            RequestError.internalError(undefined, `Muse A2A task ${task.id} did not settle within ${promptTimeoutMs}ms`),
          )
          return
        }
        await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
        let current: A2aTask
        try {
          current = await deps.a2a.getTask(task.id)
        } catch (error) {
          deps.logger.warn(`muse-agent-acp poll failed for task ${task.id}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const record = sessions.get(sessionId)
        if (record) record.updatedAt = Date.now()
        const state = current.status.state
        if (state === 'completed' || state === 'input-required') {
          const reply = extractTaskText(current)
          if (reply) await emitText(sessionId, reply).catch(() => undefined)
          settleInflight(sessionId, 'end_turn')
          return
        }
        if (state === 'canceled') {
          settleInflight(sessionId, 'cancelled')
          return
        }
        if (state === 'failed' || state === 'rejected' || state === 'auth-required') {
          const reply = extractTaskText(current)
          if (state === 'auth-required') {
            if (reply) await emitText(sessionId, reply).catch(() => undefined)
            settleInflight(sessionId, 'refusal')
            return
          }
          rejectInflight(
            sessionId,
            RequestError.internalError(undefined, reply || `Muse A2A task ${task.id} ended in state ${state}`),
          )
          return
        }
        // submitted / working: keep polling
      }
    }

    queueMicrotask(() => {
      void conn.closed.finally(() => {
        // Transport went away: settle only this connection's prompt promises.
        // The A2A tasks themselves keep running on the agent side.
        for (const sessionId of [...ownedInflight]) {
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
        // Best-effort transcript replay: find the most recent A2A task in
        // this context and replay its message history as session updates.
        // A fresh (or already forgotten) context simply replays nothing.
        try {
          const tasks = await deps.a2a.listTasks(50)
          const task = tasks.find(candidate => candidate.contextId === params.sessionId)
          if (task) {
            for (const entry of task.history) {
              const text = entry.parts
                .filter(part => part.kind === 'text' && typeof part.text === 'string')
                .map(part => part.text as string)
                .join('')
              if (!text) continue
              await conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: entry.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
                  content: { type: 'text', text },
                },
              })
            }
          }
        } catch (error) {
          deps.logger.warn(`muse-agent-acp history replay failed for ${params.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
        }
        return {}
      },

      async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
        const record = ensureSession(params.sessionId, params.cwd)
        record.updatedAt = Date.now()
        return {}
      },

      async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
        const entry = inflight.get(params.sessionId)
        if (entry?.taskId) {
          await deps.a2a.cancelTask(entry.taskId).catch(() => undefined)
        }
        if (entry) settleInflight(params.sessionId, 'cancelled')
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
        if (entry.taskId) {
          await deps.a2a.cancelTask(entry.taskId).catch(() => undefined)
        }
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
