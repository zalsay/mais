import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import type { BotGoalState, QueuedMessageItem } from '../types.js'
import {
  fetchNativeChat, mergeNativeMessages, NativeChatError, parseNativeGoal, postNativeChat, readNativeChatEvents, requestNativeModel,
  type NativeChatPage, type NativeDefaultModelDetails, type NativeDefaultModelUpdate, type NativeMessage, type NativeModelTarget,
  type NativePendingApproval, type NativePendingQuestion, type NativeQuestionAnswerEntry,
} from '../api/maisNativeChat.js'

const SESSION_EXPIRED = '主 Bot 登录已失效，请重新登录后再试。'
const SYNC_NOTICE = '主 Bot 连接中断，正在尝试恢复。已提交的消息不会重发。'
const SUBMIT_NOTICE = '未能确认消息是否受理。请先核对会话记录；系统不会自动重发。'

interface SteerBubble {
  id: string
  itemId: string
  requestId?: string
  text: string
  time: number
  baselineSeq: number
  attachments?: NativeMessage['attachments']
  steerError?: string
}

export interface NativePromptAttachment {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly dataBase64: string
}

export function useMaisNativeChat(endpoint: Readonly<Ref<string | undefined>>, isCurrentAccount: () => boolean = () => true) {
  const durable = ref<NativeMessage[]>([])
  const pendingMessages = ref<Array<NativeMessage & { requestId: string; baselineSeq: number }>>([])
  const steerBubbles = ref<SteerBubble[]>([])
  const transient = ref<NativeMessage | null>(null)
  const messages = computed<Array<NativeMessage & { steerError?: string }>>(() => {
    const steerItems: Array<NativeMessage & { steerError?: string }> = steerBubbles.value.map(b => ({
      id: b.id,
      seq: 0,
      role: 'user' as const,
      text: b.text,
      time: b.time,
      isSteer: true,
      ...(b.requestId ? { requestId: b.requestId } : {}),
      ...(b.attachments ? { attachments: b.attachments } : {}),
      ...(b.steerError ? { steerError: b.steerError } : { steerPending: true }),
    }))
    const activeSteer = steerBubbles.value.filter(b => !b.steerError)
    for (const item of serverQueue.value) {
      if (item.placement !== 'steering') continue
      const covered = activeSteer.some(b =>
        b.itemId === item.id
        || (item.rpcId && b.requestId === item.rpcId)
        || b.text.trim() === item.text.trim(),
      )
      if (covered) continue
      steerItems.push({
        id: `steer-queue-${item.id}`,
        seq: 0,
        role: 'user',
        text: item.text,
        time: Date.now(),
        isSteer: true,
        ...(item.rpcId ? { requestId: item.rpcId } : {}),
        steerPending: true,
      })
    }
    const base = [...durable.value, ...pendingMessages.value, ...steerItems]
    return transient.value
      ? [...base, { ...transient.value, id: `transient:${transient.value.id}` }]
      : base
  })
  const running = ref(false)
  const loaded = ref(false)
  const connected = ref(false)
  const hasMore = ref(false)
  const earliestSeq = ref<number>()
  const loadingOlder = ref(false)
  const submitting = ref(false)
  const cancelling = ref(false)
  const responding = ref(false)
  const updatingQueueId = ref<string | null>(null)
  const updatingGoal = ref(false)
  const cancelRequested = ref(false)
  const pendingQuestion = ref<NativePendingQuestion>()
  const pendingApproval = ref<NativePendingApproval>()
  const goal = ref<BotGoalState | null>(null)
  const serverQueue = ref<QueuedMessageItem[]>([])
  const pendingQueue = ref<Array<QueuedMessageItem & { requestId: string }>>([])
  const queue = computed<QueuedMessageItem[]>(() => {
    let base = serverQueue.value.filter(item => item.placement !== 'steering')
    if (pendingQueue.value.length > 0) {
      const admittedRpcIds = new Set(serverQueue.value.map(item => item.rpcId).filter((id): id is string => Boolean(id)))
      const unmatched = pendingQueue.value.filter(item => item.placement !== 'steering' && !admittedRpcIds.has(item.requestId))
      if (unmatched.length > 0) base = [...base, ...unmatched]
    }
    const active = steerBubbles.value.filter(b => !b.steerError)
    if (active.length === 0) return base
    const hiddenIds = new Set(active.map(b => b.itemId))
    const hiddenRpcIds = new Set(active.map(b => b.requestId).filter((id): id is string => Boolean(id)))
    return base.filter(item => !hiddenIds.has(item.id) && !(item.rpcId && hiddenRpcIds.has(item.rpcId)))
  })
  const syncNotice = ref<string>()
  const actionNotice = ref<string>()
  const modelDetails = ref<NativeDefaultModelDetails>()
  const modelPending = ref(false)
  const modelError = ref<string>()
  let uncertainRequest: string | undefined
  let stream: AbortController | undefined
  let older: AbortController | undefined
  let cancelMutation: AbortController | undefined
  const promptControllers = new Set<AbortController>()
  let activePromptCount = 0
  let respondAbort: AbortController | undefined
  let queueAbort: AbortController | undefined
  let goalAbort: AbortController | undefined
  let modelAbort: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryCount = 0
  let extendedHistory = false
  let sessionId: string | undefined
  const sessionIdState = ref<string | undefined>()
  let unauthorized = false

  function stopsStream() {
    stream?.abort()
    stream = undefined
    clearTimeout(retry)
    retry = undefined
  }

  function stopAndClear() {
    stopsStream()
    older?.abort()
    older = undefined
    cancelMutation?.abort()
    cancelMutation = undefined
    for (const controller of promptControllers) controller.abort()
    promptControllers.clear()
    activePromptCount = 0
    respondAbort?.abort()
    respondAbort = undefined
    queueAbort?.abort()
    queueAbort = undefined
    goalAbort?.abort()
    goalAbort = undefined
    modelAbort?.abort()
    modelAbort = undefined
    durable.value = []
    transient.value = null
    running.value = loaded.value = connected.value = hasMore.value = loadingOlder.value = false
    submitting.value = cancelling.value = responding.value = cancelRequested.value = false
    updatingQueueId.value = null
    updatingGoal.value = false
    modelPending.value = false
    modelDetails.value = undefined
    modelError.value = undefined
    pendingQuestion.value = undefined
    pendingApproval.value = undefined
    goal.value = null
    serverQueue.value = []
    pendingQueue.value = []
    pendingMessages.value = []
    steerBubbles.value = []
    earliestSeq.value = undefined
    retryCount = 0
    extendedHistory = false
    sessionId = undefined
    sessionIdState.value = undefined
    unauthorized = false
    uncertainRequest = syncNotice.value = actionNotice.value = undefined
  }

  function isValid(url: string) { return endpoint.value === url && isCurrentAccount() }

  function recordUnauthorized(error: unknown): boolean {
    if (!(error instanceof NativeChatError) || (error.status !== 401 && error.status !== 403)) return false
    stopAndClear()
    unauthorized = true
    syncNotice.value = SESSION_EXPIRED
    return true
  }

  function reconcilePendingQueue(incomingMessages?: readonly NativeMessage[], nextServerQueue?: readonly QueuedMessageItem[]) {
    if (pendingQueue.value.length === 0) return
    const committedIds = new Set(
      (incomingMessages ?? durable.value)
        .filter(m => m.role === 'user' && m.requestId)
        .map(m => m.requestId!),
    )
    const admittedRpcIds = new Set(
      (nextServerQueue ?? serverQueue.value).map(item => item.rpcId).filter((id): id is string => Boolean(id)),
    )
    const admittedTexts = new Set((nextServerQueue ?? serverQueue.value).map(item => item.text))
    pendingQueue.value = pendingQueue.value.filter(item =>
      !committedIds.has(item.requestId)
      && !admittedRpcIds.has(item.requestId)
      && (admittedRpcIds.size > 0 || !admittedTexts.has(item.text)),
    )
  }

  function reconcilePendingMessages(incoming?: readonly NativeMessage[], nextQueue?: readonly QueuedMessageItem[]) {
    if (pendingMessages.value.length === 0) return
    const queuedRpcIds = new Set(
      (nextQueue ?? []).map(item => item.rpcId).filter((id): id is string => Boolean(id)),
    )
    const userMessages = (incoming ?? []).filter(message => message.role === 'user')
    const matchedRequestIds = new Set(
      userMessages.map(message => message.requestId).filter((id): id is string => Boolean(id)),
    )
    pendingMessages.value = pendingMessages.value.filter((item) => {
      if (queuedRpcIds.has(item.requestId) || matchedRequestIds.has(item.requestId)) return false
      return !userMessages.some(message => message.seq > item.baselineSeq && message.text.trim() === item.text.trim())
    })
  }

  function reconcileSteerBubbles(incoming: readonly NativeMessage[]) {
    if (steerBubbles.value.length === 0) return
    const userMessages = [...durable.value, ...incoming].filter(m => m.role === 'user')
    steerBubbles.value = steerBubbles.value.filter(b => {
      const matched = userMessages.some(m =>
        (b.requestId && m.requestId === b.requestId)
        || (m.seq > b.baselineSeq && m.text.trim() === b.text.trim()),
      )
      if (matched) serverQueue.value = serverQueue.value.filter(i => i.id !== b.itemId)
      return !matched
    })
  }

  function merge(incoming: readonly NativeMessage[]) {
    durable.value = mergeNativeMessages(durable.value, incoming)
    reconcilePendingQueue(incoming)
    reconcilePendingMessages(incoming)
    reconcileSteerBubbles(incoming)
    if (uncertainRequest && incoming.some(message => message.role === 'user' && message.requestId === uncertainRequest)) {
      uncertainRequest = undefined
      if (actionNotice.value === SUBMIT_NOTICE) actionNotice.value = undefined
    }
  }

  function trackRunning(next: boolean) {
    const wasRunning = running.value
    running.value = next
    if (!next) {
      transient.value = null
      cancelRequested.value = false
      pendingQuestion.value = undefined
      pendingApproval.value = undefined
      pendingQueue.value = []
      if (wasRunning) pendingMessages.value = []
    }
  }

  function applyPage(page: NativeChatPage, authoritative = false) {
    if (page.sessionId && sessionId && page.sessionId !== sessionId) {
      older?.abort()
      older = undefined
      loadingOlder.value = false
      extendedHistory = false
      durable.value = []
      steerBubbles.value = []
      transient.value = null
    }
    sessionId = page.sessionId ?? sessionId
    sessionIdState.value = sessionId
    merge(page.messages)
    loaded.value = true
    trackRunning(page.running)
    if (authoritative || page.pendingQuestion) pendingQuestion.value = page.pendingQuestion
    if (authoritative || page.pendingApproval) pendingApproval.value = page.pendingApproval
    if (authoritative || page.queue) {
      const next = [...(page.queue ?? [])]
      serverQueue.value = next
      reconcilePendingQueue(undefined, next)
      reconcilePendingMessages(undefined, next)
    }
    if (authoritative || page.goal !== undefined) goal.value = page.goal ?? null
    if (!extendedHistory) {
      hasMore.value = page.hasMore
      earliestSeq.value = page.earliestSeq ?? page.messages[0]?.seq
    }
  }

  function startStream() {
    const url = endpoint.value
    if (!url || !isValid(url) || unauthorized || stream || (typeof navigator !== 'undefined' && navigator.onLine === false)) return
    const controller = stream = new AbortController()
    const current = () => stream === controller && isValid(url)
    let sawSnapshot = false
    let idle: ReturnType<typeof setTimeout> | undefined
    const resetIdle = () => {
      clearTimeout(idle)
      idle = setTimeout(() => controller.abort(), 60_000)
    }
    resetIdle()
    // History is an independent read. A late GET must not roll back a newer live snapshot.
    const history = new AbortController()
    void fetchNativeChat(url, AbortSignal.any([controller.signal, history.signal, AbortSignal.timeout(12_000)]))
      .then(page => { if (current() && !controller.signal.aborted && !sawSnapshot) applyPage(page) })
      .catch(error => { if (current() && !controller.signal.aborted && !sawSnapshot) recordUnauthorized(error) })
    void readNativeChatEvents(url, controller.signal, event => {
      if (!current() || controller.signal.aborted) return
      resetIdle()
      if (event.type === 'snapshot') {
        sawSnapshot = true
        history.abort()
        connected.value = true
        syncNotice.value = undefined
        retryCount = 0
        transient.value = null
        applyPage(event, true)
      } else if (event.type === 'message') {
        merge([event.message])
        if (event.message.role === 'assistant') transient.value = null
      } else if (event.type === 'state') {
        trackRunning(event.running)
        if (event.error && !uncertainRequest) actionNotice.value = event.error
      } else if (event.type === 'transient') {
        transient.value = event.message
      } else if (event.type === 'question/requested') {
        pendingQuestion.value = event.question
      } else if (event.type === 'question/resolved') {
        if (pendingQuestion.value?.eventId === event.eventId) pendingQuestion.value = undefined
      } else if (event.type === 'approval/requested') {
        pendingApproval.value = event.approval
      } else if (event.type === 'approval/resolved') {
        if (pendingApproval.value?.eventId === event.eventId) pendingApproval.value = undefined
      } else if (event.type === 'queue') {
        const next = [...event.queue]
        serverQueue.value = next
        reconcilePendingQueue(undefined, next)
        reconcilePendingMessages(undefined, next)
      } else if (event.type === 'goal') {
        goal.value = event.goal
      }
    }).catch(error => {
      if (current() && !controller.signal.aborted) recordUnauthorized(error)
    }).finally(() => {
      clearTimeout(idle)
      if (!current()) return
      stream = undefined
      connected.value = false
      transient.value = null
      syncNotice.value = SYNC_NOTICE
      retry = setTimeout(() => { retry = undefined; startStream() }, Math.min(1000 * 2 ** retryCount++, 8000))
    })
  }

  function reconnect() {
    if (!endpoint.value || unauthorized) return
    stopsStream()
    connected.value = false
    retryCount = 0
    startStream()
  }

  function retryConnection() { unauthorized = false; reconnect() }

  async function loadOlder(): Promise<boolean> {
    const url = endpoint.value
    const cursor = earliestSeq.value
    if (!url || !isValid(url) || unauthorized || !hasMore.value || cursor === undefined || older) return false
    const controller = older = new AbortController()
    loadingOlder.value = true
    try {
      const page = await fetchNativeChat(url, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]), cursor)
      if (older !== controller || !isValid(url) || (page.sessionId && page.sessionId !== sessionId)) return false
      merge(page.messages)
      extendedHistory = true
      const nextCursor = page.earliestSeq ?? page.messages[0]?.seq
      hasMore.value = page.hasMore && nextCursor !== undefined && nextCursor < cursor
      earliestSeq.value = nextCursor ?? cursor
      if (actionNotice.value === '暂时无法读取更早的记录，请重试。') actionNotice.value = undefined
      return true
    } catch (error) {
      if (older === controller && isValid(url) && !recordUnauthorized(error)) actionNotice.value = '暂时无法读取更早的记录，请重试。'
      return false
    } finally {
      if (older === controller) { older = undefined; loadingOlder.value = false }
    }
  }

  async function mutate(
    action: 'prompt' | 'cancel',
    body: { text?: string; requestId?: string; mode?: 'queue' | 'steer'; attachments?: readonly NativePromptAttachment[] },
  ): Promise<void> {
    const url = endpoint.value
    if (!url || !isValid(url) || unauthorized) return
    if (action === 'cancel' && cancelMutation) return
    const controller = new AbortController()
    if (action === 'cancel') { cancelMutation = controller; cancelling.value = true }
    else {
      promptControllers.add(controller)
      activePromptCount += 1
      submitting.value = true
    }
    actionNotice.value = undefined
    uncertainRequest = undefined
    const isActive = () => action === 'cancel' ? cancelMutation === controller : promptControllers.has(controller)
    try {
      await postNativeChat(url, action, body, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      if (isActive() && isValid(url) && action === 'cancel' && running.value) cancelRequested.value = true
    } catch (error) {
      if (action === 'prompt' && body.requestId) {
        pendingQueue.value = pendingQueue.value.filter(item => item.requestId !== body.requestId)
        pendingMessages.value = pendingMessages.value.filter(item => item.requestId !== body.requestId)
        if (body.mode === 'steer' && !durable.value.some(message => message.role === 'user' && message.requestId === body.requestId)) {
          const detail = error instanceof Error ? error.message : String(error)
          steerBubbles.value = steerBubbles.value.map(b => b.requestId === body.requestId ? { ...b, steerError: detail } : b)
        }
      }
      if (!isValid(url) || !isActive() || recordUnauthorized(error)) return
      if (action === 'prompt' && !durable.value.some(message => message.role === 'user' && message.requestId === body.requestId)) {
        uncertainRequest = body.requestId
        actionNotice.value = SUBMIT_NOTICE
      } else if (action === 'cancel') {
        actionNotice.value = '未能确认取消是否受理，请以会话状态为准。'
      }
      // Recover reads only; a prompt is never retried automatically.
      reconnect()
    } finally {
      if (action === 'cancel') {
        if (cancelMutation === controller) { cancelMutation = undefined; cancelling.value = false }
      } else {
        promptControllers.delete(controller)
        activePromptCount = Math.max(0, activePromptCount - 1)
        if (activePromptCount === 0) submitting.value = false
      }
    }
  }

  function submit(
    text: string,
    requestId: string,
    mode: 'queue' | 'steer' = 'queue',
    attachments: readonly NativePromptAttachment[] = [],
  ) {
    const trimmed = text.trim()
    if (!trimmed && attachments.length === 0) return
    if (running.value) {
      if (mode === 'steer') {
        const baselineSeq = durable.value.reduce((max, message) => Math.max(max, message.seq), 0)
        const mappedAttachments = attachments.length
          ? attachments.map(att => ({
              kind: att.kind,
              name: att.name,
              mimeType: att.mimeType,
              size: att.size,
              ...(att.kind === 'image' ? { previewUrl: `data:${att.mimeType};base64,${att.dataBase64}` } : {}),
            }))
          : undefined
        steerBubbles.value = [
          ...steerBubbles.value.filter(b => b.requestId !== requestId),
          {
            id: `optimistic-user-steer-${requestId}`,
            itemId: requestId,
            requestId,
            text: trimmed,
            time: Date.now(),
            baselineSeq,
            ...(mappedAttachments ? { attachments: mappedAttachments } : {}),
          },
        ]
      } else {
        pendingQueue.value = [
          ...pendingQueue.value.filter(item => item.requestId !== requestId),
          {
            id: `pending:${requestId}`,
            requestId,
            placement: 'queued',
            text: trimmed,
            pending: true,
          },
        ]
      }
    } else {
      const baselineSeq = durable.value.reduce((max, message) => Math.max(max, message.seq), 0)
      pendingMessages.value = [
        ...pendingMessages.value.filter(item => item.requestId !== requestId),
        {
          id: `pending-msg:${requestId}`,
          seq: baselineSeq + pendingMessages.value.length + 1,
          role: 'user',
          text: trimmed,
          time: Date.now(),
          requestId,
          baselineSeq,
          ...(attachments.length
            ? {
              attachments: attachments.map(att => ({
                kind: att.kind,
                name: att.name,
                mimeType: att.mimeType,
                size: att.size,
                ...(att.kind === 'image' ? { previewUrl: `data:${att.mimeType};base64,${att.dataBase64}` } : {}),
              })),
            }
            : {}),
        },
      ]
    }
    return mutate('prompt', {
      ...(trimmed ? { text: trimmed } : {}),
      requestId,
      mode,
      ...(attachments.length ? { attachments: attachments.map(({ kind, name, mimeType, size, dataBase64 }) => ({ kind, name, mimeType, size, dataBase64 })) } : {}),
    })
  }
  function cancel() { if (running.value && !cancelRequested.value) return mutate('cancel', {}) }

  async function updateQueueItem(
    itemId: string,
    action: { kind: 'edit'; text: string } | { kind: 'remove' } | { kind: 'steer' },
  ): Promise<void> {
    const url = endpoint.value
    if (!url || !isValid(url) || queueAbort || unauthorized) return
    const controller = queueAbort = new AbortController()
    updatingQueueId.value = itemId
    actionNotice.value = undefined
    const steerItem = action.kind === 'steer' ? queue.value.find(item => item.id === itemId) : undefined
    const steerBubbleId = steerItem ? `optimistic-user-steer-${itemId}` : undefined
    if (steerItem && steerBubbleId) {
      steerBubbles.value = [
        ...steerBubbles.value.filter(b => b.id !== steerBubbleId),
        {
          id: steerBubbleId,
          itemId,
          ...(steerItem.rpcId ? { requestId: steerItem.rpcId } : {}),
          text: steerItem.text,
          time: Date.now(),
          baselineSeq: durable.value.reduce((max, message) => Math.max(max, message.seq), 0),
        },
      ]
    }
    try {
      await postNativeChat(url, 'queue', { itemId, action }, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
    } catch (error) {
      if (!isValid(url) || queueAbort !== controller || recordUnauthorized(error)) return
      if (steerBubbleId) {
        const detail = error instanceof Error ? error.message : String(error)
        steerBubbles.value = steerBubbles.value.map(b => b.id === steerBubbleId ? { ...b, steerError: detail } : b)
      }
      actionNotice.value = '排队消息操作失败，请重试。'
      reconnect()
    } finally {
      if (queueAbort === controller) { queueAbort = undefined; updatingQueueId.value = null }
    }
  }

  async function sendInteractionResponse(
    kind: 'question' | 'approval',
    eventId: string,
    payload: object,
  ): Promise<void> {
    const url = endpoint.value
    if (!url || !isValid(url) || respondAbort || unauthorized) return
    const controller = respondAbort = new AbortController()
    responding.value = true
    actionNotice.value = undefined
    try {
      await postNativeChat(url, 'respond', { kind, eventId, ...payload }, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      if (respondAbort === controller && isValid(url)) {
        if (kind === 'question' && pendingQuestion.value?.eventId === eventId) pendingQuestion.value = undefined
        if (kind === 'approval' && pendingApproval.value?.eventId === eventId) pendingApproval.value = undefined
      }
    } catch (error) {
      if (!isValid(url) || respondAbort !== controller || recordUnauthorized(error)) return
      if (error instanceof NativeChatError && error.status === 409) {
        if (kind === 'question' && pendingQuestion.value?.eventId === eventId) pendingQuestion.value = undefined
        if (kind === 'approval' && pendingApproval.value?.eventId === eventId) pendingApproval.value = undefined
        actionNotice.value = '该请求已失效或已处理，请刷新重试。'
        reconnect()
      } else {
        actionNotice.value = '未能提交确认，请重试。'
      }
    } finally {
      if (respondAbort === controller) { respondAbort = undefined; responding.value = false }
    }
  }

  async function updateGoal(
    action: { kind: 'edit'; objective: string } | { kind: 'pause' } | { kind: 'resume' } | { kind: 'clear' },
  ): Promise<void> {
    const url = endpoint.value
    const current = goal.value
    if (!url || !isValid(url) || !current || goalAbort || unauthorized) return
    const controller = goalAbort = new AbortController()
    updatingGoal.value = true
    actionNotice.value = undefined
    try {
      const res = await postNativeChat(url, 'goal', {
        id: current.id,
        revision: current.revision,
        action,
      }, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])) as { goal?: unknown } | undefined
      if (goalAbort === controller && isValid(url) && res && 'goal' in res) {
        const nextGoal = parseNativeGoal(res.goal)
        if (nextGoal !== undefined) goal.value = nextGoal
      }
    } catch (error) {
      if (!isValid(url) || goalAbort !== controller || recordUnauthorized(error)) return
      actionNotice.value = '目标操作失败，请重试。'
      reconnect()
    } finally {
      if (goalAbort === controller) { goalAbort = undefined; updatingGoal.value = false }
    }
  }

  function respondQuestion(answers: readonly NativeQuestionAnswerEntry[] | { cancelled: true }) {
    const q = pendingQuestion.value
    if (!q) return
    if (!Array.isArray(answers) && q.state === 'continued') {
      pendingQuestion.value = undefined
      return
    }
    return sendInteractionResponse(
      'question',
      q.eventId,
      Array.isArray(answers)
        ? { ...(q.callId ? { callId: q.callId } : {}), answers }
        : { cancelled: true },
    )
  }

  function respondApproval(outcome: 'allowed-once' | 'rejected') {
    const appr = pendingApproval.value
    if (!appr) return
    return sendInteractionResponse('approval', appr.eventId, { outcome })
  }

  function setModelDetails(details: NativeDefaultModelDetails): void {
    modelDetails.value = details
    modelError.value = undefined
  }

  async function loadModels(): Promise<void> {
    const url = endpoint.value
    if (!url || !isValid(url) || unauthorized || modelPending.value) return
    const controller = modelAbort = new AbortController()
    modelPending.value = true
    modelError.value = undefined
    try {
      const result = await requestNativeModel(url, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]))
      if (modelAbort === controller && isValid(url)) modelDetails.value = result
    } catch (error) {
      if (modelAbort === controller && isValid(url) && !recordUnauthorized(error)) {
        modelError.value = error instanceof Error ? error.message : String(error)
      }
    } finally {
      if (modelAbort === controller) { modelAbort = undefined; modelPending.value = false }
    }
  }

  async function updateModel(target: NativeModelTarget, selection: NativeDefaultModelUpdate): Promise<void> {
    const url = endpoint.value
    if (!url || !isValid(url) || unauthorized) return
    modelAbort?.abort()
    const controller = modelAbort = new AbortController()
    modelPending.value = true
    modelError.value = undefined
    try {
      const result = await requestNativeModel(
        url,
        AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        { target, selection },
      )
      if (modelAbort === controller && isValid(url)) modelDetails.value = result
    } catch (error) {
      if (modelAbort === controller && isValid(url) && !recordUnauthorized(error)) {
        modelError.value = error instanceof Error ? error.message : String(error)
      }
      throw error
    } finally {
      if (modelAbort === controller) { modelAbort = undefined; modelPending.value = false }
    }
  }

  const onVisible = () => { if (document.visibilityState === 'visible') reconnect() }
  const onOnline = () => reconnect()
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
  if (typeof window !== 'undefined') window.addEventListener('online', onOnline)
  watch(endpoint, () => { stopAndClear(); startStream() }, { immediate: true, flush: 'sync' })
  onScopeDispose(() => {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
    if (typeof window !== 'undefined') window.removeEventListener('online', onOnline)
    stopAndClear()
  })
  const canSubmit = computed(() => loaded.value && !unauthorized)
  return { messages, running, loaded, connected, hasMore, loadingOlder, submitting, cancelling, responding,
    updatingQueueId, updatingGoal, cancelRequested, pendingQuestion, pendingApproval, goal, queue, syncNotice, actionNotice,
    modelDetails, modelPending, modelError, canSubmit, sessionId: sessionIdState,
    retryConnection, submit, cancel, updateQueueItem, updateGoal, respondQuestion, respondApproval, loadOlder,
    setModelDetails, loadModels, updateModel }
}
