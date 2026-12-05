import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import {
  fetchNativeChat, mergeNativeMessages, NativeChatError, postNativeChat, readNativeChatEvents,
  type NativeChatPage, type NativeMessage,
} from '../api/maisNativeChat.js'

const SESSION_EXPIRED = '主 Bot 登录已失效，请重新登录后再试。'
const SYNC_NOTICE = '主 Bot 连接中断，正在尝试恢复。已提交的消息不会重发。'
const SUBMIT_NOTICE = '未能确认消息是否受理。请先核对会话记录；系统不会自动重发。'

export function useMaisNativeChat(endpoint: Readonly<Ref<string | undefined>>, isCurrentAccount: () => boolean = () => true) {
  const durable = ref<NativeMessage[]>([])
  const transient = ref<NativeMessage | null>(null)
  const messages = computed(() => transient.value
    ? [...durable.value, { ...transient.value, id: `transient:${transient.value.id}` }]
    : durable.value)
  const running = ref(false)
  const loaded = ref(false)
  const connected = ref(false)
  const hasMore = ref(false)
  const earliestSeq = ref<number>()
  const loadingOlder = ref(false)
  const submitting = ref(false)
  const cancelling = ref(false)
  const cancelRequested = ref(false)
  const syncNotice = ref<string>()
  const actionNotice = ref<string>()
  let uncertainRequest: string | undefined
  let stream: AbortController | undefined
  let older: AbortController | undefined
  let mutation: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryCount = 0
  let extendedHistory = false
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
    mutation?.abort()
    mutation = undefined
    durable.value = []
    transient.value = null
    running.value = loaded.value = connected.value = hasMore.value = loadingOlder.value = false
    submitting.value = cancelling.value = cancelRequested.value = false
    earliestSeq.value = undefined
    retryCount = 0
    extendedHistory = false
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

  function merge(incoming: readonly NativeMessage[]) {
    durable.value = mergeNativeMessages(durable.value, incoming)
    if (uncertainRequest && incoming.some(message => message.role === 'user' && message.requestId === uncertainRequest)) {
      uncertainRequest = undefined
      if (actionNotice.value === SUBMIT_NOTICE) actionNotice.value = undefined
    }
  }

  function trackRunning(next: boolean) {
    running.value = next
    if (!next) {
      transient.value = null
      cancelRequested.value = false
    }
  }

  function applyPage(page: NativeChatPage) {
    merge(page.messages)
    loaded.value = true
    trackRunning(page.running)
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
        applyPage(event)
      } else if (event.type === 'message') {
        merge([event.message])
        if (event.message.role === 'assistant') transient.value = null
      } else if (event.type === 'state') {
        trackRunning(event.running)
        if (event.error && !uncertainRequest) actionNotice.value = event.error
      } else if (event.type === 'transient') {
        transient.value = event.message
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
      if (older !== controller || !isValid(url)) return false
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

  async function mutate(action: 'prompt' | 'cancel', body: { text?: string; requestId?: string }): Promise<void> {
    const url = endpoint.value
    if (!url || !isValid(url) || mutation || unauthorized) return
    const controller = mutation = new AbortController()
    const pending = action === 'prompt' ? submitting : cancelling
    pending.value = true
    actionNotice.value = undefined
    uncertainRequest = undefined
    try {
      await postNativeChat(url, action, body, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
      if (mutation === controller && isValid(url) && action === 'cancel' && running.value) cancelRequested.value = true
    } catch (error) {
      if (!isValid(url) || mutation !== controller || recordUnauthorized(error)) return
      if (action === 'prompt' && !durable.value.some(message => message.role === 'user' && message.requestId === body.requestId)) {
        uncertainRequest = body.requestId
        actionNotice.value = SUBMIT_NOTICE
      } else if (action === 'cancel') {
        actionNotice.value = '未能确认取消是否受理，请以会话状态为准。'
      }
      // Recover reads only; a prompt is never retried automatically.
      reconnect()
    } finally {
      if (mutation === controller) { mutation = undefined; pending.value = false }
    }
  }

  function submit(text: string, requestId: string) {
    if (text.trim()) return mutate('prompt', { text: text.trim(), requestId })
  }
  function cancel() { if (running.value && !cancelRequested.value) return mutate('cancel', {}) }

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
  const canSubmit = computed(() => loaded.value && !submitting.value && !cancelling.value && !unauthorized)
  return { messages, running, loaded, connected, hasMore, loadingOlder, submitting, cancelling, cancelRequested,
    syncNotice, actionNotice, canSubmit, retryConnection, submit, cancel, loadOlder }
}