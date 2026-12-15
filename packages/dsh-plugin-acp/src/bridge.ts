import { randomUUID } from 'node:crypto'
import type {
  Agent as AcpAgent,
  AgentSideConnection,
  AuthenticateRequest,
  AuthenticateResponse,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  StopReason,
} from '@agentclientprotocol/sdk'
import { PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle, AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway'
import type {
  ApiProxy,
  ClientResponse,
  HostFrame,
  MuxFrame,
  RpcId,
  RpcMethodMap,
  RpcResult,
} from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session/types'
import { pluginVersion } from './version.js'

type ApiSessionId = Parameters<ApiProxy['sessions']['history']>[0]['payload']['sessionId']
const apiSessionId = (id: string): ApiSessionId => id as unknown as ApiSessionId
const apiRpcId = (id: string): RpcId => id as unknown as RpcId
import {
  DSH_EXT_METHODS,
  DSH_EXT_NOTIFICATIONS,
  DSH_META_KEY,
  DSH_PROTOCOL_VERSION,
  type DshCapabilitiesMeta,
  type DshEventsSubscribeExtParams,
  type DshExportReadExtParams,
  type DshExportReadExtResult,
  type DshRespondExtParams,
  type DshRpcExtParams,
  type DshRpcExtResult,
  type DshTypertExtParams,
  type DshTypertExtResult,
} from '@dsh-hub/protocol'
import type { ResolvedNodeConfig } from './config.js'
import {
  acpPromptToDshParts,
  sessionEventToAcpUpdates,
  turnEndToAcpStopReason,
  wrapSessionNotification,
} from './acp-mapper.js'

export interface BridgeDependencies {
  readonly ctx: Context
  readonly apiProxy: ApiProxy
  readonly agents: AgentRegistry
  readonly typertGateway?: TypertGateway
  readonly config: ResolvedNodeConfig
  readonly logger: {
    info(message: string): void
    warn(message: string): void
    error(message: string): void
  }
}

interface InflightPrompt {
  readonly resolve: (reason: StopReason) => void
  readonly reject: (error: Error) => void
}

function encodeTypertValueForJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value instanceof Uint8Array) {
    return { $base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') }
  }
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map(item => encodeTypertValueForJson(item, seen))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = encodeTypertValueForJson(v, seen)
  }
  return out
}

function toRequestError(error: { code: string; message: string; details?: unknown }): RequestError {
  if (error.code === 'bad-request' || error.code === 'invalid-time-zone' || error.code === 'title-invalid') {
    return RequestError.invalidParams(error.details, error.message)
  }
  return RequestError.internalError(error.details, `${error.code}: ${error.message}`)
}

function unwrapRpc<T>(res: { result: RpcResult<T> }): T {
  if (res.result.ok) return res.result.value
  throw toRequestError(res.result.error)
}

const RPC_NAMESPACE_TO_API_KEY: Readonly<Record<string, keyof ApiProxy>> = {
  session: 'sessions',
  subagent: 'subagents',
  host: 'host',
  workspace: 'workspace',
  skill: 'skills',
  agentPreset: 'agentPresets',
  goal: 'goals',
  settings: 'settings',
  credentials: 'credentials',
  llm: 'llm',
}

/**
 * Invoke any ApiProxy unary method dynamically by its RpcMethodMap key.
 * All methods in RpcMethodMap accept ({ rpcId, payload }, signal?) and return Promise<RpcResponse<T>>.
 */
async function dispatchApiProxyMethod(
  apiProxy: ApiProxy,
  method: string,
  payload: unknown,
  rpcId: string,
  signal: AbortSignal,
): Promise<RpcResult<unknown>> {
  const dot = method.indexOf('.')
  if (dot <= 0 || dot === method.length - 1) {
    return {
      ok: false,
      error: { code: 'bad-request', message: `Unknown RPC method: ${method}`, details: { issues: [] } },
    }
  }
  const ns = method.slice(0, dot)
  const op = method.slice(dot + 1)
  const apiKey = RPC_NAMESPACE_TO_API_KEY[ns]
  if (!apiKey) {
    return {
      ok: false,
      error: { code: 'bad-request', message: `Unsupported RPC namespace: ${ns}`, details: { issues: [] } },
    }
  }
  const domain = apiProxy[apiKey] as unknown as Record<string, unknown> | undefined
  const fn = domain?.[op]
  if (typeof fn !== 'function') {
    return {
      ok: false,
      error: { code: 'bad-request', message: `Unsupported RPC method: ${method}`, details: { issues: [] } },
    }
  }
  const request = { rpcId: apiRpcId(rpcId), payload }
  const response = await (fn as (req: unknown, sig: AbortSignal) => Promise<{ result: RpcResult<unknown> }>).call(
    domain,
    request,
    signal,
  )
  return response.result
}

const KNOWN_RPC_METHODS: readonly (keyof RpcMethodMap)[] = [
  'session.list', 'session.search', 'session.create', 'session.history',
  'session.models', 'session.selectModel', 'session.rename', 'session.fork',
  'session.prompt', 'session.attachment', 'session.updateQueue', 'session.cancel',
  'subagent.list', 'subagent.history', 'subagent.prompt', 'subagent.interrupt',
  'host.describe', 'host.pickDirectory', 'host.listDirectory', 'host.createDirectory', 'host.openPath',
  'workspace.list', 'workspace.create', 'workspace.rename', 'workspace.delete',
  'workspace.insertBefore', 'workspace.insertSessionBefore', 'workspace.archiveSession',
  'skill.list',
  'agentPreset.list', 'agentPreset.select', 'agentPreset.read', 'agentPreset.copy', 'agentPreset.openDocument', 'agentPreset.remove',
  'goal.create', 'goal.edit', 'goal.pause', 'goal.resume', 'goal.complete', 'goal.clear',
  'settings.describe', 'settings.openDocument', 'settings.update', 'settings.replace', 'settings.mutate',
  'credentials.describe', 'credentials.set', 'credentials.unset',
  'llm.providers', 'llm.models', 'llm.discoverModels',
]

/**
 * Create a per-connection ACP Agent adapter over a shared dsh host runtime.
 * Disconnecting this connection tears down ONLY stream subscriptions, never live agents.
 */
export function createDshAcpBridge(deps: BridgeDependencies): (conn: AgentSideConnection) => AcpAgent {
  return (conn: AgentSideConnection): AcpAgent => {
    const connectionAbort = new AbortController()
    const inflightPrompts = new Map<string, InflightPrompt[]>()
    const pendingPermissions = new Set<string>()
    const ownedHandles = new Map<string, AgentHandle>()
    let dshEventsSubscribed = false
    let streamStarted = false

    const startDownstreamPumps = (): void => {
      if (streamStarted) return
      streamStarted = true

      // Pump 1: ApiProxy mux stream -> ACP session/update AND/OR _dsh/mux.frame
      void (async () => {
        try {
          const stream = deps.apiProxy.events.mux(
            { rpcId: apiRpcId(randomUUID()), payload: {} },
            connectionAbort.signal,
          )
          for await (const req of stream) {
            if (connectionAbort.signal.aborted) break
            const frame = req.payload
            if (dshEventsSubscribed) {
              await conn.extNotification(DSH_EXT_NOTIFICATIONS.muxFrame, {
                rpcId: req.rpcId,
                frame: frame as unknown as Record<string, unknown>,
              }).catch(() => undefined)
            }
            await handleMuxFrameForStandardAcp(frame, req.rpcId)
          }
        } catch (error) {
          if (!connectionAbort.signal.aborted) {
            deps.logger.warn(`dsh-plugin-acp mux pump stopped: ${String(error)}`)
          }
        }
      })()

      // Pump 2: ApiProxy host stream -> _dsh/host.frame (+ status/title updates)
      void (async () => {
        try {
          const stream = deps.apiProxy.events.host(
            { rpcId: apiRpcId(randomUUID()), payload: {} },
            connectionAbort.signal,
          )
          for await (const req of stream) {
            if (connectionAbort.signal.aborted) break
            const frame = req.payload
            if (dshEventsSubscribed) {
              await conn.extNotification(DSH_EXT_NOTIFICATIONS.hostFrame, {
                rpcId: req.rpcId,
                frame: frame as unknown as Record<string, unknown>,
              }).catch(() => undefined)
            }
            handleHostFrameForStandardAcp(frame)
          }
        } catch (error) {
          if (!connectionAbort.signal.aborted) {
            deps.logger.warn(`dsh-plugin-acp host pump stopped: ${String(error)}`)
          }
        }
      })()
    }

    const settleInflight = (sessionId: string, reason: StopReason): void => {
      const queue = inflightPrompts.get(sessionId)
      if (!queue || queue.length === 0) return
      inflightPrompts.delete(sessionId)
      for (const entry of queue) entry.resolve(reason)
    }

    const rejectInflight = (sessionId: string, error: Error): void => {
      const queue = inflightPrompts.get(sessionId)
      if (!queue || queue.length === 0) return
      inflightPrompts.delete(sessionId)
      for (const entry of queue) entry.reject(error)
    }

    const handleMuxFrameForStandardAcp = async (frame: MuxFrame, rpcId: string): Promise<void> => {
      if (frame.type === 'session/event') {
        const event = frame.event
        const updates = sessionEventToAcpUpdates(event, {
          includeUserMessages: false,
          liveChunks: true,
        })
        for (const update of updates) {
          await conn.sessionUpdate(wrapSessionNotification(frame.sessionId, update)).catch(() => undefined)
        }
        if (event.type === 'turn/end') {
          if (event.data.reason.kind === 'error') {
            rejectInflight(
              frame.sessionId,
              RequestError.internalError(undefined, event.data.reason.error.message),
            )
          } else {
            settleInflight(frame.sessionId, turnEndToAcpStopReason(event.data.reason))
          }
        }
      } else if (frame.type === 'approval/requested' && !dshEventsSubscribed) {
        // Pure ACP fallback: forward approval via standard ACP session/request_permission
        if (pendingPermissions.has(rpcId)) return
        pendingPermissions.add(rpcId)
        void conn.requestPermission({
          sessionId: frame.sessionId,
          toolCall: {
            toolCallId: frame.callId ?? frame.approvalId,
            title: frame.toolName,
            rawInput: frame.reason ? { reason: frame.reason } : undefined,
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        }).then(async ({ outcome }) => {
          if (outcome.outcome === 'cancelled') return
          const decision = outcome.optionId === 'allow-once' ? 'allowed-once' : 'rejected'
          const response: ClientResponse = {
            type: 'client-response',
            rpcId: apiRpcId(rpcId),
            result: {
              ok: true,
              value: {
                sessionId: frame.sessionId,
                approvalId: frame.approvalId,
                outcome: decision,
              },
            },
          }
          await deps.apiProxy.respond(response).catch(() => undefined)
        }).finally(() => {
          pendingPermissions.delete(rpcId)
        })
      }
    }

    const handleHostFrameForStandardAcp = (frame: HostFrame): void => {
      if (frame.type === 'host/session-status' && !frame.running) {
        settleInflight(frame.sessionId, 'end_turn')
      } else if (frame.type === 'host/agent-error') {
        rejectInflight(frame.sessionId, RequestError.internalError(undefined, frame.message))
      }
    }

    queueMicrotask(() => {
      void conn.closed.finally(() => {
        connectionAbort.abort()
        // Settle local prompt promises for this disconnected transport only;
        // live dsh agents continue running and stay resumable on reconnect.
        for (const sessionId of [...inflightPrompts.keys()]) {
          settleInflight(sessionId, 'cancelled')
        }
      })
    })

    return {
      async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
        startDownstreamPumps()
        const dshMeta: DshCapabilitiesMeta = {
          version: DSH_PROTOCOL_VERSION,
          nodeId: deps.config.nodeId,
          displayName: deps.config.displayName,
          hasTypertGateway: deps.typertGateway !== undefined,
          features: [
            'steer',
            'queue-edit',
            'fork',
            'directory-browse',
            'workspaces',
            'agent-presets',
            'model-selection',
            'user-questions',
            'background-jobs',
            'session-export',
            'session-search',
            'session-projections',
          ],
        }
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentInfo: {
            name: 'dsh-plugin-acp',
            title: deps.config.displayName,
            version: pluginVersion,
          },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true,
            },
            sessionCapabilities: {
              list: {},
              resume: {},
              fork: {},
              close: {},
            },
            _meta: {
              [DSH_META_KEY]: dshMeta,
            },
          },
          authMethods: [],
        }
      },

      async authenticate(_params: AuthenticateRequest): Promise<AuthenticateResponse> {
        return {}
      },

      async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
        const res = await deps.apiProxy.sessions.list({
          rpcId: apiRpcId(randomUUID()),
          payload: { cursor: params.cursor ?? undefined },
        })
        const { items } = unwrapRpc(res)
        const filtered = params.cwd
          ? items.filter(item => item.cwd === params.cwd)
          : items

        return {
          sessions: filtered.map(item => {
            const titleVal = (item.projections?.values as Record<string, unknown> | undefined)?.['title']
            return {
              sessionId: item.sessionId,
              cwd: item.cwd ?? process.cwd(),
              title: typeof titleVal === 'string' ? titleVal : null,
              updatedAt: new Date(item.updatedAt).toISOString(),
              _meta: {
                [DSH_META_KEY]: {
                  running: item.running,
                  blank: item.blank,
                  parentSessionId: item.parentSessionId,
                  origin: item.origin,
                  agentPreset: item.agentPreset,
                  projections: item.projections,
                },
              },
            }
          }),
        }
      },

      async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
        const dshMeta = (params._meta?.[DSH_META_KEY] as Record<string, unknown> | undefined) ?? {}
        const res = await deps.apiProxy.sessions.create({
          rpcId: apiRpcId(randomUUID()),
          payload: {
            cwd: params.cwd,
            workspaceId: typeof dshMeta['workspaceId'] === 'string' ? dshMeta['workspaceId'] as never : undefined,
            sessionId: typeof dshMeta['sessionId'] === 'string' ? apiSessionId(dshMeta['sessionId']) : undefined,
            agentPreset: typeof dshMeta['agentPreset'] === 'string' ? dshMeta['agentPreset'] : undefined,
          },
        })
        const created = unwrapRpc(res)
        const modelsRes = await deps.apiProxy.sessions.models({
          rpcId: apiRpcId(randomUUID()),
          payload: { sessionId: created.sessionId },
        })
        const models = modelsRes.result.ok ? modelsRes.result.value : undefined

        return {
          sessionId: created.sessionId,
          ...(models ? {
            configOptions: [{
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select' as const,
              currentValue: `${models.current.provider}:${models.current.model}`,
              options: models.groups.map(group => ({
                group: group.id,
                name: group.name,
                options: group.models.map(m => ({
                  value: `${group.id}:${m.id}`,
                  name: m.name,
                  description: m.description ?? null,
                })),
              })),
            }],
          } : {}),
          _meta: {
            [DSH_META_KEY]: {
              agentPreset: created.agentPreset,
              models,
            },
          },
        }
      },

      async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
        const sessionId = params.sessionId as SessionId
        const dshMeta = (params._meta?.[DSH_META_KEY] as Record<string, unknown> | undefined) ?? {}
        const maxMessages = typeof dshMeta['maxMessages'] === 'number' ? dshMeta['maxMessages'] : 50
        const beforeSeq = typeof dshMeta['beforeSeq'] === 'number' ? dshMeta['beforeSeq'] : undefined
        const skipReplay = dshMeta['skipReplay'] === true

        // Ensure live agent is attached/resumable if requested
        if (dshMeta['attach'] === true && !deps.agents.get(sessionId)) {
          const handle = await deps.agents.resume({ resumeSessionId: sessionId })
          ownedHandles.set(params.sessionId, handle)
        }

        const historyRes = await deps.apiProxy.sessions.history({
          rpcId: apiRpcId(randomUUID()),
          payload: { sessionId: apiSessionId(params.sessionId), beforeSeq, maxMessages },
        })
        const history = unwrapRpc(historyRes)

        if (!skipReplay) {
          for (const entry of history.events) {
            const updates = sessionEventToAcpUpdates(entry.event as SessionEvent, {
              includeUserMessages: true,
              liveChunks: false,
            })
            for (const update of updates) {
              await conn.sessionUpdate(wrapSessionNotification(sessionId, update)).catch(() => undefined)
            }
          }
        }

        return {
          _meta: {
            [DSH_META_KEY]: {
              events: history.events,
              hasMore: history.hasMore,
              projections: history.projections,
            },
          },
        }
      },

      async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
        const sessionId = params.sessionId as SessionId
        if (!deps.agents.get(sessionId)) {
          const handle = await deps.agents.resume({ resumeSessionId: sessionId })
          ownedHandles.set(params.sessionId, handle)
        }
        return {}
      },

      async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
        await deps.apiProxy.sessions.cancel({
          rpcId: apiRpcId(randomUUID()),
          payload: { sessionId: apiSessionId(params.sessionId) },
        }).catch(() => undefined)
        settleInflight(params.sessionId, 'cancelled')

        const handle = ownedHandles.get(params.sessionId)
        if (handle) {
          ownedHandles.delete(params.sessionId)
          await handle.dispose()
          return {}
        }

        const live = deps.agents.get(params.sessionId as SessionId)
        if (live) {
          live.cancel({ kind: 'user' })
          await live.whenIdle().catch(() => undefined)
        }
        return {}
      },

      async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
        const dshMeta = (params._meta?.[DSH_META_KEY] as Record<string, unknown> | undefined) ?? {}
        const atSeq = typeof dshMeta['atSeq'] === 'number' ? dshMeta['atSeq'] : undefined
        const res = await deps.apiProxy.sessions.fork({
          rpcId: apiRpcId(randomUUID()),
          payload: { sessionId: apiSessionId(params.sessionId), atSeq },
        })
        const forked = unwrapRpc(res)
        return { sessionId: forked.sessionId }
      },

      async prompt(params: PromptRequest): Promise<PromptResponse> {
        const sessionId = params.sessionId
        const dshMeta = (params._meta?.[DSH_META_KEY] as Record<string, unknown> | undefined) ?? {}
        const mode = dshMeta['mode'] === 'steer' ? 'steer' : 'queue'
        const clientTimeZone = typeof dshMeta['clientTimeZone'] === 'string'
          ? dshMeta['clientTimeZone']
          : undefined
        const isAsync = dshMeta['async'] === true
        const content = acpPromptToDshParts(params.prompt)
        if (content.length === 0) {
          throw RequestError.invalidParams(undefined, 'Prompt contains no supported content blocks')
        }

        const submitPrompt = async (): Promise<{ accepted: true; command?: { kind: 'success'; text?: string } }> => {
          const res = await deps.apiProxy.sessions.prompt({
            rpcId: apiRpcId(randomUUID()),
            payload: { sessionId: apiSessionId(sessionId), mode, content, clientTimeZone },
          })
          return unwrapRpc(res)
        }

        if (isAsync) {
          const ack = await submitPrompt()
          return {
            stopReason: 'end_turn',
            _meta: { [DSH_META_KEY]: ack },
          }
        }

        return new Promise<PromptResponse>((resolve, reject) => {
          const queue = inflightPrompts.get(sessionId) ?? []
          queue.push({
            resolve: stopReason => resolve({ stopReason }),
            reject,
          })
          inflightPrompts.set(sessionId, queue)

          void submitPrompt().then((ack) => {
            // Slash commands settle immediately without opening an agent turn
            if (ack.command) {
              settleInflight(sessionId, 'end_turn')
            }
          }).catch((err: unknown) => {
            rejectInflight(sessionId, err instanceof Error ? err : RequestError.internalError(undefined, String(err)))
          })
        })
      },

      async cancel(params: CancelNotification): Promise<void> {
        await deps.apiProxy.sessions.cancel({
          rpcId: apiRpcId(randomUUID()),
          payload: { sessionId: apiSessionId(params.sessionId) },
        }).catch(() => undefined)
        settleInflight(params.sessionId, 'cancelled')
      },

      async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
        const text = params.modeId === 'plan'
          ? '/plan'
          : `/permission ${params.modeId}`
        const res = await deps.apiProxy.sessions.prompt({
          rpcId: apiRpcId(randomUUID()),
          payload: {
            sessionId: apiSessionId(params.sessionId),
            mode: 'queue',
            content: [{ type: 'text', text }],
          },
        })
        unwrapRpc(res)
        return {}
      },

      async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
        if (params.configId === 'model' && typeof params.value === 'string') {
          const idx = params.value.indexOf(':')
          if (idx <= 0) throw RequestError.invalidParams(undefined, 'Expected provider:model format')
          const provider = params.value.slice(0, idx)
          const model = params.value.slice(idx + 1)
          unwrapRpc(await deps.apiProxy.sessions.selectModel({
            rpcId: apiRpcId(randomUUID()),
            payload: { sessionId: apiSessionId(params.sessionId), provider, model },
          }))
        } else if (params.configId === 'agentPreset' && typeof params.value === 'string') {
          unwrapRpc(await deps.apiProxy.agentPresets.select({
            rpcId: apiRpcId(randomUUID()),
            payload: { sessionId: apiSessionId(params.sessionId), agentPreset: params.value },
          }))
        } else {
          throw RequestError.invalidParams(undefined, `Unsupported config option: ${params.configId}`)
        }
        return { configOptions: [] }
      },

      async extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
        if (method === DSH_EXT_METHODS.rpc) {
          const req = params as unknown as DshRpcExtParams
          const rpcId = req.rpcId ?? randomUUID()
          const result = await dispatchApiProxyMethod(
            deps.apiProxy,
            req.method,
            req.payload,
            rpcId,
            connectionAbort.signal,
          )
          const out: DshRpcExtResult = { rpcId, result }
          return out as unknown as Record<string, unknown>
        }

        if (method === DSH_EXT_METHODS.typert) {
          const req = params as unknown as DshTypertExtParams
          if (!deps.typertGateway) {
            const out: DshTypertExtResult = {
              ok: false,
              error: { code: 'internal', message: 'TypertGateway is not mounted on this dsh node' },
            }
            return out as unknown as Record<string, unknown>
          }
          const slash = req.endpoint.indexOf('/')
          if (slash <= 0 || slash === req.endpoint.length - 1) {
            return {
              ok: false,
              error: { code: 'bad-request', message: `Expected "<namespace>/<method>" endpoint, got: ${req.endpoint}` },
            } satisfies DshTypertExtResult as unknown as Record<string, unknown>
          }
          const namespace = req.endpoint.slice(0, slash)
          const op = req.endpoint.slice(slash + 1)
          try {
            const connectionService = typeof deps.ctx?.get === 'function'
              ? (deps.ctx.get('connection' as never) as { browserPeer?: { signal?: { aborted?: boolean } } } | undefined)
              : undefined
            const liveBrowserPeer = connectionService?.browserPeer
            const peer = liveBrowserPeer?.signal && !liveBrowserPeer.signal.aborted
              ? liveBrowserPeer
              : {
                  id: `acp-bridge:${randomUUID()}`,
                  ctx: deps.ctx,
                  principal: { kind: 'owner' as const },
                  interactions: 'answer' as const,
                  signal: connectionAbort.signal,
                  dispose: async () => {},
                }
            const value = await deps.typertGateway.invoke({
              namespace,
              method: op,
              args: req.args ?? {},
              peer,
              signal: connectionAbort.signal,
            } as Parameters<TypertGateway['invoke']>[0])
            return { ok: true, value: encodeTypertValueForJson(value) } satisfies DshTypertExtResult as unknown as Record<string, unknown>
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const code = typeof (error as { code?: unknown })?.code === 'string'
              ? (error as { code: string }).code
              : 'internal'
            return { ok: false, error: { code, message } } satisfies DshTypertExtResult as unknown as Record<string, unknown>
          }
        }

        if (method === DSH_EXT_METHODS.respond) {
          const req = params as unknown as DshRespondExtParams
          const receipt = await deps.apiProxy.respond({
            type: 'client-response',
            rpcId: apiRpcId(req.rpcId),
            result: { ok: true, value: req.payload },
          })
          return receipt as unknown as Record<string, unknown>
        }

        if (method === DSH_EXT_METHODS.exportRead) {
          const req = params as unknown as DshExportReadExtParams
          const response = await deps.apiProxy.downloads.sessionLog(
            {
              sessionId: apiSessionId(req.sessionId),
              includeDescendants: req.includeDescendants ?? true,
            },
            connectionAbort.signal,
          )
          if (!response.ok) {
            const text = await response.text().catch(() => response.statusText)
            throw RequestError.internalError(undefined, `session.export failed (${response.status}): ${text}`)
          }
          const buf = Buffer.from(await response.arrayBuffer())
          const disposition = response.headers.get('content-disposition') ?? ''
          const filenameMatch = /filename="?([^";]+)"?/i.exec(disposition)
          const out: DshExportReadExtResult = {
            filename: filenameMatch?.[1] ?? `${req.sessionId}.zip`,
            contentType: response.headers.get('content-type') ?? 'application/zip',
            dataBase64: buf.toString('base64'),
            byteLength: buf.byteLength,
          }
          return out as unknown as Record<string, unknown>
        }

        if (method === DSH_EXT_METHODS.eventsSubscribe) {
          const req = params as unknown as DshEventsSubscribeExtParams
          dshEventsSubscribed = req.subscribe !== false
          startDownstreamPumps()
          return { subscribed: dshEventsSubscribed, rpcMethods: KNOWN_RPC_METHODS }
        }

        throw RequestError.methodNotFound(method)
      },

      async extNotification(_method: string, _params: Record<string, unknown>): Promise<void> {
        // Reserved for future one-way client -> node signals
      },
    }
  }
}
