import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ApiProxy, HostFrame, MuxFrame, RpcResult } from '@deepseek-ai/dsh-host-apiproxy/api'

interface V2SessionController {
  list(request: Record<string, unknown>, signal: AbortSignal): Promise<{ items: unknown[] }>
  search(request: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  create(request: Record<string, unknown>): Promise<{ sessionId: string; agentPreset?: string }>
  selectModel(request: Record<string, unknown>): Promise<unknown>
  modelCatalog(): Promise<{
    default: { provider: string; model: string }
    routableProviders?: unknown[]
    groups: unknown[]
    failures?: unknown[]
  }>
  projections?(request: { sessionId: string }, signal: AbortSignal): Promise<{ values?: Record<string, unknown> } | null>
  rename(request: Record<string, unknown>): Promise<unknown>
  fork(request: Record<string, unknown>): Promise<{ sessionId: string }>
  prompt(request: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  updateQueue(request: Record<string, unknown>): Promise<unknown>
  cancel(request: Record<string, unknown>): unknown
  events(request: Record<string, unknown>, signal: AbortSignal): Promise<{ records: unknown[]; hasMore: boolean }>
  state(request: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>
  control(signal: AbortSignal): AsyncIterable<{ type: string; sessionId?: string; value?: unknown; seq?: number; changes?: unknown[] }>
}

type CordisUnsubscribe = () => void
type CordisEventContext = {
  on?: (event: string, listener: (...args: any[]) => void, options?: { global?: boolean }) => CordisUnsubscribe
}

interface V2DirectoryPickerController {
  pick(signal: AbortSignal): Promise<string | null>
  list(path: string | undefined, signal: AbortSignal): Promise<unknown>
  createDirectory(path: string, name: string): Promise<string>
}

interface V2FileUploads {
  uploadStream(request: {
    sessionId: string
    data: AsyncIterable<Uint8Array>
    signal?: AbortSignal
    name?: string
  }): Promise<{ receiptId: string }>
}

async function wrapRpc<T>(fn: () => Promise<T>): Promise<{ result: RpcResult<T> }> {
  try {
    const value = await fn()
    return { result: { ok: true, value } }
  } catch (error) {
    const code = typeof (error as { code?: unknown })?.code === 'string'
      ? (error as { code: string }).code
      : 'internal'
    const message = error instanceof Error ? error.message : String(error)
    return {
      result: { ok: false, error: { code, message } } as unknown as RpcResult<T>,
    }
  }
}

function extractProjectedModelSelection(
  value: unknown,
): { provider: string; model: string; reasoningEffort?: string } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const candidate = (record['next'] ?? record['lastUsed'] ?? record) as {
    provider?: unknown
    model?: unknown
    reasoningEffort?: unknown
  }
  if (typeof candidate?.provider !== 'string' || !candidate.provider || typeof candidate?.model !== 'string' || !candidate.model) {
    return undefined
  }
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...(typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort ? { reasoningEffort: candidate.reasoningEffort } : {}),
  }
}

async function* emptyAsyncStream(): AsyncIterable<never> {
  // Keep open until consumer aborts
}

/**
 * Compatibility adapter translating `@deepseek-ai/dsh-api-session-controller`
 * (`dsh >= 0.2.2`) into the `ApiProxy` shape used by `createDshAcpBridge`.
 */
export function createV2ApiProxyShim(ctx: Context): ApiProxy {
  const sc = () => ctx.get('sessionController') as V2SessionController | undefined
  const dp = () => ctx.get('directoryPickerController') as V2DirectoryPickerController | undefined
  const fu = () => ctx.get('fileUploads') as V2FileUploads | undefined
  const hostListeners = new Set<(frame: HostFrame) => void>()

  const emitHostFrame = (frame: HostFrame): void => {
    for (const listener of hostListeners) {
      listener(frame)
    }
  }

  const sessions = {
    list: async (_req: { payload?: Record<string, unknown> }, signal?: AbortSignal) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      const res = await controller.list({}, signal ?? new AbortController().signal)
      return { items: res.items ?? [] }
    }),

    search: async (req: { payload: Record<string, unknown> }, signal?: AbortSignal) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      return controller.search(req.payload, signal ?? new AbortController().signal)
    }),

    create: async (req: { payload: Record<string, unknown> }) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      return controller.create(req.payload ?? {})
    }),

    history: async (
      req: { payload: { sessionId: string; beforeSeq?: number; maxMessages?: number } },
      signal?: AbortSignal,
    ) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      const sig = signal ?? new AbortController().signal
      const page = await controller.events({
        address: { kind: 'session', sessionId: req.payload.sessionId },
        beforeSeq: req.payload.beforeSeq,
        maxMessages: req.payload.maxMessages ?? 50,
      }, sig)
      return {
        events: page.records ?? [],
        hasMore: Boolean(page.hasMore),
        projections: undefined,
      }
    }),

    models: async (req: { payload: { sessionId: string } }, signal?: AbortSignal) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      const sig = signal ?? new AbortController().signal
      const [catalog, st, proj] = await Promise.all([
        controller.modelCatalog(),
        controller.state({ sessionId: req.payload.sessionId }, sig).catch(() => undefined),
        controller.projections?.({ sessionId: req.payload.sessionId }, sig).catch(() => undefined),
      ])
      const projected = extractProjectedModelSelection(proj?.values?.['modelSelection'])
      const current = projected ?? (st?.['model'] as { provider: string; model: string; reasoningEffort?: string } | undefined) ?? catalog.default
      return {
        routable: Array.isArray(catalog.routableProviders) ? catalog.routableProviders.length > 0 : true,
        current,
        groups: catalog.groups ?? [],
        failures: catalog.failures ?? [],
      }
    }),

    selectModel: async (req: { payload: Record<string, unknown> }) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      return controller.selectModel(req.payload)
    }),

    rename: async (req: { payload: Record<string, unknown> }) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      return controller.rename(req.payload)
    }),

    fork: async (req: { payload: Record<string, unknown> }) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      return controller.fork(req.payload)
    }),

    prompt: async (req: { rpcId?: string; payload: Record<string, unknown> }, signal?: AbortSignal) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      const sig = signal ?? new AbortController().signal
      const sessionId = String(req.payload['sessionId'] ?? '')
      const rawContent = Array.isArray(req.payload['content'])
        ? req.payload['content'] as Array<Record<string, unknown>>
        : []
      const uploader = fu()
      const resolvedContent: unknown[] = []
      for (const part of rawContent) {
        if (part['type'] === 'file' && typeof part['dataBase64'] === 'string' && !part['receiptId']) {
          const name = typeof part['name'] === 'string' && part['name'] ? part['name'] : 'attachment'
          const bytes = Buffer.from(part['dataBase64'], 'base64')
          if (uploader) {
            const uploaded = await uploader.uploadStream({
              sessionId,
              name,
              signal: sig,
              data: (async function* () { yield bytes })(),
            })
            resolvedContent.push({ type: 'file', receiptId: uploaded.receiptId })
          } else {
            resolvedContent.push({
              type: 'text',
              text: `[上传文件: ${name} (${bytes.byteLength} bytes)]\n${bytes.toString('utf8')}`,
            })
          }
        } else {
          resolvedContent.push(part)
        }
      }
      const res = await controller.prompt({
        requestId: req.rpcId || randomUUID(),
        ...req.payload,
        ...(rawContent.length > 0 ? { content: resolvedContent } : {}),
      }, sig) as { accepted?: boolean; command?: unknown }
      if (sessionId && !res?.command) {
        emitHostFrame({ type: 'host/session-status', sessionId: sessionId as never, running: true })
        const agents = ctx.get('agents') as { get?: (id: unknown) => { whenIdle?: () => Promise<void> } | undefined } | undefined
        const live = agents?.get?.(sessionId)
        if (live?.whenIdle) {
          void live.whenIdle().finally(() => {
            emitHostFrame({ type: 'host/session-status', sessionId: sessionId as never, running: false })
          })
        }
      }
      return res
    }),

    updateQueue: async (req: { payload: Record<string, unknown> }) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      return controller.updateQueue(req.payload)
    }),

    cancel: async (req: { payload: Record<string, unknown> }) => wrapRpc(async () => {
      const controller = sc()
      if (!controller) throw new Error('sessionController not mounted')
      return controller.cancel(req.payload)
    }),
  }

  const host = {
    listDirectory: async (req: { payload?: { path?: string } }, signal?: AbortSignal) => wrapRpc(async () => {
      const picker = dp()
      if (!picker) throw new Error('directoryPickerController not mounted')
      return picker.list(req.payload?.path, signal ?? new AbortController().signal)
    }),
    pickDirectory: async (_req: unknown, signal?: AbortSignal) => wrapRpc(async () => {
      const picker = dp()
      if (!picker) throw new Error('directoryPickerController not mounted')
      return { path: await picker.pick(signal ?? new AbortController().signal) }
    }),
    createDirectory: async (req: { payload: { path: string; name: string } }) => wrapRpc(async () => {
      const picker = dp()
      if (!picker) throw new Error('directoryPickerController not mounted')
      return { path: await picker.createDirectory(req.payload.path, req.payload.name) }
    }),
  }

  const events = {
    mux: async function* (
      _req: unknown,
      signal: AbortSignal,
    ): AsyncIterable<{ rpcId: string; payload: MuxFrame }> {
      const controller = sc()
      const cordisCtx = ctx as unknown as CordisEventContext
      if (!controller && typeof cordisCtx.on !== 'function') {
        yield* emptyAsyncStream()
        return
      }

      const queue: MuxFrame[] = []
      let notify: (() => void) | undefined
      const push = (frame: MuxFrame): void => {
        queue.push(frame)
        notify?.()
        notify = undefined
      }

      const disposers: CordisUnsubscribe[] = []
      if (typeof cordisCtx.on === 'function') {
        disposers.push(cordisCtx.on('session/event', (session: { id: string }, event: { seq?: number; time?: number; type?: string; data?: unknown }) => {
          if (signal.aborted || !session?.id || !event?.type) return
          push({
            type: 'session/event',
            sessionId: session.id,
            event,
          } as unknown as MuxFrame)
          if (event.type === 'turn/start') {
            emitHostFrame({ type: 'host/session-status', sessionId: session.id as never, running: true })
          } else if (event.type === 'turn/end') {
            emitHostFrame({ type: 'host/session-status', sessionId: session.id as never, running: false })
          }
        }, { global: true }))

        disposers.push(cordisCtx.on('agent/assistant-stream', (payload: { agent?: { session?: { id: string; seq?: number } }; frame?: { type?: string; time?: number; chunk?: Record<string, unknown> } }) => {
          const session = payload?.agent?.session
          const frame = payload?.frame
          if (signal.aborted || !session?.id || frame?.type !== 'chunk' || !frame.chunk) return
          const chunkType = frame.chunk['type']
          if (chunkType !== 'text-delta' && chunkType !== 'reasoning-delta') return
          push({
            type: 'session/event',
            sessionId: session.id,
            event: {
              seq: session.seq ?? 0,
              time: frame.time ?? Date.now(),
              type: 'assistant/chunk',
              data: { chunk: frame.chunk },
            },
          } as unknown as MuxFrame)
        }, { global: true }))
      }

      if (controller) {
        void (async () => {
          try {
            for await (const frame of controller.control(signal)) {
              if (signal.aborted) break
              if (frame.type === 'projection' && frame.sessionId && Array.isArray(frame.changes)) {
                push({
                  type: 'session/projections',
                  sessionId: frame.sessionId,
                  seq: frame.seq ?? 0,
                  changes: frame.changes,
                } as unknown as MuxFrame)
                for (const change of frame.changes) {
                  if (change && typeof change === 'object' && 'key' in change && 'value' in change) {
                    push({
                      type: 'session/projection',
                      sessionId: frame.sessionId,
                      key: (change as { key: unknown }).key,
                      value: (change as { value: unknown }).value,
                    } as unknown as MuxFrame)
                  }
                }
              }
            }
          } catch {
            // Stream closed or aborted
          }
        })()
      }

      const onAbort = (): void => {
        notify?.()
        notify = undefined
      }
      signal.addEventListener('abort', onAbort, { once: true })

      try {
        while (!signal.aborted) {
          while (queue.length > 0) {
            const payload = queue.shift()!
            yield { rpcId: randomUUID(), payload }
          }
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
      } finally {
        for (const dispose of disposers) {
          try { dispose() } catch { /* ignore */ }
        }
        signal.removeEventListener('abort', onAbort)
      }
    },
    host: async function* (
      _req: unknown,
      signal: AbortSignal,
    ): AsyncIterable<{ rpcId: string; payload: HostFrame }> {
      const queue: HostFrame[] = []
      let notify: (() => void) | undefined
      const listener = (frame: HostFrame): void => {
        queue.push(frame)
        notify?.()
        notify = undefined
      }
      hostListeners.add(listener)
      const cordisCtx = ctx as unknown as CordisEventContext
      const disposers: CordisUnsubscribe[] = []
      if (typeof cordisCtx.on === 'function') {
        disposers.push(cordisCtx.on('session/created', (session: { id: string; cwd?: string; seq?: number; header?: { origin?: string } }) => {
          if (signal.aborted || !session?.id) return
          listener({
            type: 'host/session-added',
            sessionId: session.id,
            cwd: session.cwd,
            origin: session.header?.origin,
            blank: (session.seq ?? 0) === 0,
          } as unknown as HostFrame)
        }, { global: true }))
      }
      const onAbort = (): void => {
        notify?.()
        notify = undefined
      }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        while (!signal.aborted) {
          while (queue.length > 0) {
            const frame = queue.shift()!
            yield { rpcId: randomUUID(), payload: frame }
          }
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
      } finally {
        hostListeners.delete(listener)
        for (const dispose of disposers) {
          try { dispose() } catch { /* ignore */ }
        }
        signal.removeEventListener('abort', onAbort)
      }
    },
  }

  return {
    sessions,
    host,
    events,
    agentPresets: {
      list: async () => wrapRpc(async () => ({ presets: [] })),
      select: async () => wrapRpc(async () => ({ ok: true })),
    },
    downloads: {
      sessionLog: async () => new Response('Export via sessionController is not yet wired', { status: 501 }),
    },
    respond: async () => ({ accepted: false }),
  } as unknown as ApiProxy
}
