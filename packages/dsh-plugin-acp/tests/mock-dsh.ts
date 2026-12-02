import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import { RpcId, type ApiProxy, type HostFrame, type MuxFrame } from '@deepseek-ai/dsh-host-apiproxy/api'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session/types'

export interface MockDshHarness {
  readonly ctx: Context
  readonly disposedAgents: string[]
  readonly emittedApprovals: string[]
  readonly respondedPayloads: Array<{ rpcId: string; value: unknown }>
  emitMux(frame: MuxFrame, rpcId?: string): void
  emitHost(frame: HostFrame, rpcId?: string): void
  disposePlugin(): Promise<void>
}

export function createMockDshHarness(initialNodeOptions?: { readonly webServer?: unknown }): MockDshHarness {
  const muxQueue: Array<{ rpcId: string; payload: MuxFrame }> = []
  const hostQueue: Array<{ rpcId: string; payload: HostFrame }> = []
  const muxWaiters: Array<() => void> = []
  const hostWaiters: Array<() => void> = []
  const effectCleanups: Array<() => Promise<void> | void> = []
  const disposedAgents: string[] = []
  const emittedApprovals: string[] = []
  const respondedPayloads: Array<{ rpcId: string; value: unknown }> = []

  const sessions = new Map<string, {
    sessionId: string
    cwd: string
    title?: string
    agentPreset?: string
    running: boolean
    blank: boolean
    updatedAt: number
    events: SessionEvent[]
  }>()

  const emitMux = (frame: MuxFrame, rpcId = randomUUID()): void => {
    muxQueue.push({ rpcId, payload: frame })
    while (muxWaiters.length > 0) muxWaiters.shift()?.()
  }

  const emitHost = (frame: HostFrame, rpcId = randomUUID()): void => {
    hostQueue.push({ rpcId, payload: frame })
    while (hostWaiters.length > 0) hostWaiters.shift()?.()
  }

  async function* streamFrom<T>(
    queue: Array<{ rpcId: string; payload: T }>,
    waiters: Array<() => void>,
    signal: AbortSignal,
  ): AsyncIterable<{ rpcId: ReturnType<typeof RpcId>; payload: T }> {
    let cursor = 0
    while (!signal.aborted) {
      while (cursor < queue.length) {
        const item = queue[cursor++]!
        yield { rpcId: RpcId(item.rpcId), payload: item.payload }
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => resolve()
        signal.addEventListener('abort', onAbort, { once: true })
        waiters.push(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        })
      })
    }
  }

  const apiProxy = {
    sessions: {
      async list(req: { rpcId: ReturnType<typeof RpcId> }) {
        return {
          rpcId: req.rpcId,
          result: {
            ok: true as const,
            value: {
              items: [...sessions.values()].map(s => ({
                sessionId: SessionId(s.sessionId),
                updatedAt: s.updatedAt,
                running: s.running,
                blank: s.blank,
                cwd: s.cwd,
                agentPreset: s.agentPreset,
                projections: s.title ? { asOfSeq: 1, values: { title: s.title } } : undefined,
              })),
            },
          },
        }
      },
      async create(req: { rpcId: ReturnType<typeof RpcId>; payload: { cwd?: string; agentPreset?: string; sessionId?: string } }) {
        const sid = req.payload.sessionId ?? randomUUID()
        const cwd = req.payload.cwd ?? '/srv/demo'
        const agentPreset = req.payload.agentPreset ?? 'standard'
        sessions.set(sid, {
          sessionId: sid,
          cwd,
          agentPreset,
          running: false,
          blank: true,
          updatedAt: Date.now(),
          events: [],
        })
        emitHost({
          type: 'host/session-added',
          sessionId: SessionId(sid) as never,
          blank: true,
          cwd,
          agentPreset,
        })
        return {
          rpcId: req.rpcId,
          result: { ok: true as const, value: { sessionId: SessionId(sid), agentPreset } },
        }
      },
      async history(req: { rpcId: ReturnType<typeof RpcId>; payload: { sessionId: string } }) {
        const s = sessions.get(req.payload.sessionId)
        if (!s) {
          return {
            rpcId: req.rpcId,
            result: { ok: false as const, error: { code: 'session-not-found', message: 'Not found', details: { sessionId: req.payload.sessionId } } },
          }
        }
        return {
          rpcId: req.rpcId,
          result: {
            ok: true as const,
            value: {
              events: s.events.map(event => ({ event })),
              hasMore: false,
            },
          },
        }
      },
      async models(req: { rpcId: ReturnType<typeof RpcId> }) {
        return {
          rpcId: req.rpcId,
          result: {
            ok: true as const,
            value: {
              current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
              routable: true,
              groups: [{
                id: 'deepseek-official',
                name: 'DeepSeek',
                models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
              }],
              failures: [],
            },
          },
        }
      },
      async selectModel(req: { rpcId: ReturnType<typeof RpcId>; payload: { provider: string; model: string } }) {
        return {
          rpcId: req.rpcId,
          result: { ok: true as const, value: { selected: { provider: req.payload.provider, model: req.payload.model } } },
        }
      },
      async fork(req: { rpcId: ReturnType<typeof RpcId>; payload: { sessionId: string } }) {
        const src = sessions.get(req.payload.sessionId)
        const childId = randomUUID()
        sessions.set(childId, {
          sessionId: childId,
          cwd: src?.cwd ?? '/srv/demo',
          agentPreset: src?.agentPreset,
          running: false,
          blank: false,
          updatedAt: Date.now(),
          events: [...(src?.events ?? [])],
        })
        return { rpcId: req.rpcId, result: { ok: true as const, value: { sessionId: SessionId(childId) } } }
      },
      async prompt(req: { rpcId: ReturnType<typeof RpcId>; payload: { sessionId: string; mode: 'queue' | 'steer'; content: Array<{ type: string; text?: string }> } }) {
        const s = sessions.get(req.payload.sessionId)
        if (!s) {
          return {
            rpcId: req.rpcId,
            result: { ok: false as const, error: { code: 'session-not-found', message: 'Not found', details: { sessionId: req.payload.sessionId } } },
          }
        }
        const text = req.payload.content.map(c => c.text ?? '').join('')
        if (text.startsWith('/')) {
          return { rpcId: req.rpcId, result: { ok: true as const, value: { accepted: true as const, command: { kind: 'success' as const, text: `ran ${text}` } } } }
        }
        s.blank = false
        s.running = true
        s.updatedAt = Date.now()
        const sid = SessionId(s.sessionId) as never
        queueMicrotask(() => {
          emitMux({
            type: 'session/event',
            sessionId: sid,
            event: { seq: 1, time: Date.now(), type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'thinking...' } } } as unknown as SessionEvent,
          })
          emitMux({
            type: 'session/event',
            sessionId: sid,
            event: { seq: 2, time: Date.now(), type: 'tool/call', data: { turn: 1, step: 1, callId: 'call-1' as never, name: 'bash', arguments: '{"cmd":"ls"}' } } as unknown as SessionEvent,
          })
          emitMux({
            type: 'session/event',
            sessionId: sid,
            event: {
              seq: 3,
              time: Date.now(),
              type: 'tool/result',
              data: {
                turn: 1,
                step: 1,
                message: { id: 'm1' as never, role: 'user', content: [{ type: 'tool-result', callId: 'call-1' as never, content: [{ type: 'text', text: 'ok' }], isError: false }], source: { kind: 'tool' } },
              },
            } as unknown as SessionEvent,
          })
          emitMux({
            type: 'session/event',
            sessionId: sid,
            event: { seq: 4, time: Date.now(), type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 1, text: `echo(${req.payload.mode}): ${text}` } } } as unknown as SessionEvent,
          })
          emitMux({
            type: 'session/event',
            sessionId: sid,
            event: { seq: 5, time: Date.now(), type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } as unknown as SessionEvent,
          })
          s.running = false
        })
        return { rpcId: req.rpcId, result: { ok: true as const, value: { accepted: true as const } } }
      },
      async updateQueue(req: { rpcId: ReturnType<typeof RpcId> }) {
        return { rpcId: req.rpcId, result: { ok: true as const, value: { accepted: true as const } } }
      },
      async cancel(req: { rpcId: ReturnType<typeof RpcId> }) {
        return { rpcId: req.rpcId, result: { ok: true as const, value: { accepted: true as const } } }
      },
    },
    host: {
      async listDirectory(req: { rpcId: ReturnType<typeof RpcId>; payload: { path?: string } }) {
        return {
          rpcId: req.rpcId,
          result: {
            ok: true as const,
            value: {
              path: req.payload.path ?? '/srv',
              ancestors: ['/'],
              home: '/home/dsh',
              entries: [{ name: 'project-a', path: '/srv/project-a', hidden: false }],
            },
          },
        }
      },
    },
    agentPresets: {
      async select(req: { rpcId: ReturnType<typeof RpcId>; payload: { sessionId: string; agentPreset: string } }) {
        const s = sessions.get(req.payload.sessionId)
        if (s) s.agentPreset = req.payload.agentPreset
        return { rpcId: req.rpcId, result: { ok: true as const, value: { agentPreset: req.payload.agentPreset } } }
      },
    },
    workspace: {
      async list(req: { rpcId: ReturnType<typeof RpcId> }) {
        return { rpcId: req.rpcId, result: { ok: true as const, value: { items: [], archivedSessionIds: [] } } }
      },
    },
    events: {
      mux(_req: unknown, signal: AbortSignal) {
        return streamFrom(muxQueue, muxWaiters, signal)
      },
      host(_req: unknown, signal: AbortSignal) {
        return streamFrom(hostQueue, hostWaiters, signal)
      },
    },
    downloads: {
      async sessionLog(req: { sessionId: string }) {
        const payload = Buffer.from(`PK-mock-zip-${req.sessionId}`, 'utf8')
        return new Response(payload, {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'content-disposition': `attachment; filename="${req.sessionId}.zip"`,
          },
        })
      },
    },
    async respond(msg: { rpcId: string; result: { ok: boolean; value?: unknown } }) {
      respondedPayloads.push({ rpcId: msg.rpcId, value: msg.result.value })
      return { accepted: true as const }
    },
  } as unknown as ApiProxy

  const agents = {
    get(id: SessionId) {
      const s = sessions.get(id)
      if (!s) return undefined
      return {
        id,
        cancel: () => { s.running = false },
        whenIdle: async () => undefined,
      }
    },
    async resume(opts: { resumeSessionId: SessionId }) {
      const id = opts.resumeSessionId
      return {
        agent: {
          id,
          cancel: () => undefined,
          whenIdle: async () => undefined,
        },
        async dispose() {
          disposedAgents.push(id)
        },
      }
    },
  } as unknown as AgentRegistry

  const typertGateway: TypertGateway = {
    async invoke(req) {
      if (req.namespace === 'pluginInventory' && req.method === 'list') {
        return [{ id: 'acp-node', name: '@dsh-hub/dsh-plugin-acp', enabled: true, stage: 'active' }]
      }
      throw new Error(`Unexpected typert call: ${req.namespace}/${req.method}`)
    },
  }

  const ctx = {
    apiProxy,
    agents,
    sessions: {},
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    get(key: string) {
      if (key === 'typertGateway') return typertGateway
      if (key === 'webServer') return initialNodeOptions?.webServer
      return undefined
    },
    effect(cb: () => () => Promise<void> | void) {
      effectCleanups.push(cb())
    },
  } as unknown as Context

  return {
    ctx,
    disposedAgents,
    emittedApprovals,
    respondedPayloads,
    emitMux,
    emitHost,
    async disposePlugin() {
      for (const cleanup of effectCleanups) {
        await cleanup()
      }
    },
  }
}
