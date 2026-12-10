import { DEFAULT_REASONING_EFFORT, isReasoningEffort, type MaisBotModel, type ReasoningEffort } from '@dsh-hub/protocol'
import { DshNativeClient, type DshNativeClientConfig, type DshNativeModelCatalog } from './dsh-native-client.js'
import { CoordinatorContextError, CoordinatorExecutionError, CoordinatorCancelledError, type CoordinatorMain } from './coordinator.js'
import { delayWithAbort } from './until-abort.js'

export interface DshNativeMainConfig extends DshNativeClientConfig {
  readonly cwd?: string
  readonly provider?: string
  readonly sessionId?: string
}

type SessionRecord = { readonly type?: string; readonly event?: { readonly type?: string; readonly data?: Record<string, unknown> } }
type SessionWaitValue = {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: { readonly cursor: number; readonly running: boolean; readonly pendingInput?: readonly string[] }
  readonly output: { readonly records: readonly SessionRecord[]; readonly truncated: boolean }
}

function textFromRecord(record: SessionRecord): string {
  const event = record.event
  const data = event?.data ?? {}
  if (event?.type === 'assistant/message') {
    const message = data['message'] as { content?: Array<{ type?: string; text?: string }> } | undefined
    return (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('')
  }
  if (event?.type === 'assistant/attempt') {
    const stream = data['stream'] as Array<{ chunk?: { type?: string; text?: string } }> | undefined
    return (stream ?? []).map(item => item.chunk?.type === 'text-delta' ? item.chunk.text ?? '' : '').join('')
  }
  return ''
}

function recordError(record: SessionRecord): string | undefined {
  if (record.event?.type !== 'turn/end') return undefined
  const reason = record.event.data?.['reason'] as { kind?: string; error?: { message?: string }; failure?: { message?: string } } | undefined
  return reason?.kind === 'error' ? reason.error?.message ?? reason.failure?.message ?? 'Mais DSH Agent 执行失败。' : undefined
}

function modelsFromCatalog(catalog: DshNativeModelCatalog): MaisBotModel[] {
  return catalog.groups.flatMap(group => group.models.map(model => ({ id: model.id, name: model.name || model.id, provider: group.id })))
}

export async function loadDshNativeModels(config: DshNativeClientConfig) {
  const client = new DshNativeClient(config)
  try {
    const catalog = await client.call<DshNativeModelCatalog>('session/modelCatalog', undefined, AbortSignal.timeout(15_000))
    return { models: modelsFromCatalog(catalog), defaultModel: catalog.default?.model }
  } finally { client.close() }
}

export async function openDshNativeMain(config: DshNativeMainConfig, requestedModel: string | undefined, openSignal: AbortSignal, requestedReasoningEffort?: ReasoningEffort): Promise<CoordinatorMain> {
  const client = new DshNativeClient(config)
  const abort = new AbortController()
  const readySignal = AbortSignal.any([abort.signal, openSignal, AbortSignal.timeout(30_000)])
  let alive = true
  let currentModel: string | null = null
  let currentReasoningEffort: ReasoningEffort | undefined
  let modelUnconfirmed = false
  let catalog: MaisBotModel[] = []

  const close = (): void => {
    if (!alive) return
    alive = false
    abort.abort()
    client.close()
  }

  let sessionId: string
  const setModel = async (model: string, signal: AbortSignal, reasoningEffort?: ReasoningEffort): Promise<void> => {
    const requestSignal = AbortSignal.any([abort.signal, signal])
    catalog = modelsFromCatalog(await client.call<DshNativeModelCatalog>('session/modelCatalog', undefined, requestSignal))
    const entry = catalog.find(item => item.id === model)
    if (!entry) throw new CoordinatorContextError('主 Agent 的 DSH 原生目录未声明该模型。')
    const provider = entry.provider ?? config.provider ?? ''
    const effort = reasoningEffort ?? currentReasoningEffort ?? DEFAULT_REASONING_EFFORT
    const state = await client.call<{ running: boolean }>('session/state', { sessionId }, requestSignal)
    if (state.running) throw new CoordinatorContextError('主 Agent 的原 DSH 会话正在运行，请在空闲时切换模型。')
    try {
      const { selected } = await client.call<{ selected?: { provider?: string; model?: string; reasoningEffort?: string } }>('session/selectModel', { sessionId, provider, model, reasoningEffort: effort }, requestSignal)
      if (selected?.model !== model || selected.provider !== provider) throw new Error('Model switch not acknowledged')
      currentModel = selected.model
      currentReasoningEffort = isReasoningEffort(selected?.reasoningEffort) ? selected.reasoningEffort : effort
      modelUnconfirmed = false
    } catch (error) {
      currentModel = null
      modelUnconfirmed = true
      requestSignal.throwIfAborted()
      if (error instanceof Error && /does not support reasoning effort/i.test(error.message)) {
        throw new CoordinatorContextError(error.message)
      }
      throw new CoordinatorContextError('主 Agent 的 DSH 原生服务未确认模型切换，已保留原会话。')
    }
  }

  try {
    if (config.sessionId) sessionId = config.sessionId
    else {
      if (!config.cwd) throw new CoordinatorContextError('主 Agent 的 DSH 工作目录未配置。')
      const created = await client.call<{ sessionId: string }>('session/create', { cwd: config.cwd }, readySignal)
      sessionId = created.sessionId
    }
    // Unlike session/create, projections does not allocate a replacement for a missing session.
    const snapshot = await client.call<{ values?: { modelSelection?: { next?: { model: string; reasoningEffort?: string } | null } } } | null>('session/projections', { sessionId }, readySignal)
    if (config.sessionId && !snapshot) throw new CoordinatorContextError('主 Agent 无法找到原 DSH 会话，未创建替代会话。')
    currentModel = snapshot?.values?.modelSelection?.next?.model ?? null
    if (isReasoningEffort(snapshot?.values?.modelSelection?.next?.reasoningEffort)) {
      currentReasoningEffort = snapshot.values.modelSelection.next.reasoningEffort
    }
    if (requestedModel) await setModel(requestedModel, readySignal, requestedReasoningEffort)
  } catch (error) {
    close()
    throw error
  }

  return {
    sessionId,
    modelState: () => ({
      current: currentModel,
      ...(currentReasoningEffort ? { reasoningEffort: currentReasoningEffort } : {}),
      models: catalog,
      canSet: catalog.length > 0,
    }),
    setModel,
    isAlive: () => alive,
    requestCancel: async () => { await client.call('session/cancel', { sessionId }, AbortSignal.timeout(10_000)) },
    close,
    async prompt(_sessionId, text, emit, signal, requestId) {
      if (!alive) throw new CoordinatorExecutionError('Mais DSH 原生服务已断开。')
      if (modelUnconfirmed) throw new CoordinatorContextError('主 Agent 的模型切换未确认，未发送消息；请重新选择模型。')
      const requestSignal = AbortSignal.any([abort.signal, signal])
      try {
        const state = await client.call<{ cursor: number; running: boolean }>('session/state', { sessionId }, requestSignal)
        // DSH deduplicates prompts by request ID within the reused session.
        await client.call('session/prompt', { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }] }, requestSignal)
        const baselineCursor = state.cursor
        let output = ''
        const deadline = AbortSignal.timeout(240_000)
        const waitSignal = AbortSignal.any([requestSignal, deadline])
        while (true) {
          const waited = await client.call<SessionWaitValue>('session/wait', { sessionId, afterSeq: baselineCursor, timeoutMs: 30_000, maxMessages: 64 }, waitSignal)
          for (const record of waited.output.records) {
            const error = recordError(record)
            if (error) throw new CoordinatorExecutionError(error)
            output += textFromRecord(record)
          }
          if (waited.reason === 'input-required') throw new CoordinatorExecutionError('Mais DSH Agent 等待用户输入。')
          // DSH can observe the pre-prompt idle state once after queueing.
          // Do not complete until it has produced a post-baseline assistant record.
          if (waited.reason === 'idle' && waited.output.records.length > 0) {
            if (output) emit(output)
            return
          }
          await delayWithAbort(50, waitSignal)
        }
      } catch (error) {
        if (signal.aborted) throw signal.reason
        if (error instanceof CoordinatorExecutionError) throw error
        throw new CoordinatorExecutionError(error instanceof Error ? error.message : 'Mais DSH Agent 执行失败。')
      }
    },
  }
}
