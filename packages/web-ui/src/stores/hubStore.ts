import { computed, onScopeDispose, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import type { ApiKeyInfo, HubDownlinkEvent, HubNodeInfo, HubSessionSummary } from '@dsh-hub/protocol'
import { HubClient, resolveEffectiveBaseUrl } from '../api/hubClient.js'
import type {
  AgentPresetItem,
  BackgroundJobItem,
  ChatTimelineNode,
  CoordinatorMessage,
  DirectoryListing,
  HubSessionView,
  PendingApproval,
  PendingQuestion,
  PublicUserView,
  QueuedMessageItem,
  SessionModelsSnapshot,
  SessionStatusCategory,
  TodoEntry,
} from '../types.js'
import { appendIdentifiedAcpText, applyAcpSessionUpdate } from '../utils/acpNotification.js'
import { groupSessionsByTitle } from '../utils/sessionGroups.js'

function sessionKey(serverId: string, sessionId: string): string {
  return `${serverId}::${sessionId}`
}

function deriveIcon(cwd?: string, origin?: string): string {
  if (origin === 'subagent') return 'account_tree'
  const lower = (cwd ?? '').toLowerCase()
  if (lower.includes('ops') || lower.includes('deploy') || lower.includes('caddy')) return 'verified_user'
  if (lower.includes('bench') || lower.includes('research')) return 'travel_explore'
  if (lower.includes('script')) return 'bolt'
  return 'code'
}

function deriveStatusCategory(session: {
  running: boolean
  pendingApproval?: PendingApproval
  pendingQuestion?: PendingQuestion
  lastError?: string
}): SessionStatusCategory {
  if (session.pendingApproval || session.pendingQuestion) return 'pending'
  if (session.lastError) return 'error'
  if (session.running) return 'running'
  return 'idle'
}

function extractTextFromBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block: { type?: string; text?: string }) => (block.type === 'text' && block.text ? block.text : ''))
    .join('')
}

export function foldRawEventsToTimeline(
  entries: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>,
  running = true,
): { messages: ChatTimelineNode[]; todos: TodoEntry[] } {
  const messages: ChatTimelineNode[] = []
  let todos: TodoEntry[] = []
  let activeAssistant: ChatTimelineNode | undefined

  const ensureAssistant = (seq: number, time: number): ChatTimelineNode => {
    if (!activeAssistant) {
      activeAssistant = {
        id: `ast-${seq}`,
        seq,
        role: 'assistant',
        time,
        text: '',
        reasoning: '',
        toolCalls: [],
        isStreaming: true,
      }
      messages.push(activeAssistant)
    }
    return activeAssistant
  }

  const finishReplayedAcpReply = () => {
    if (activeAssistant?.isStreaming && activeAssistant.id.startsWith('acp-msg-')) {
      messages[messages.length - 1] = { ...activeAssistant, isStreaming: false }
    }
  }

  for (const { event } of entries) {
    if (event.type === 'user/message') {
      finishReplayedAcpReply()
      activeAssistant = undefined
      const text = extractTextFromBlocks(event.data['content'])
      const source = event.data['source'] as { kind?: string } | undefined
      if (source?.kind === 'user' && text) {
        messages.push({
          id: `usr-${event.seq}`,
          seq: event.seq,
          role: 'user',
          time: event.time,
          text,
        })
      }
    } else if (event.type === 'assistant/chunk') {
      const chunk = event.data['chunk'] as { type?: string; text?: string } | undefined
      if (chunk?.type === 'text-delta' && chunk.text) {
        const messageId = event.data['messageId']
        if (typeof messageId === 'string' && messageId) {
          activeAssistant = appendIdentifiedAcpText(messages, messageId, chunk.text, event.time, event.seq)
        } else {
          const target = ensureAssistant(event.seq, event.time)
          activeAssistant = { ...target, text: target.text + chunk.text }
          messages[messages.length - 1] = activeAssistant
        }
      } else if (chunk?.type === 'reasoning-delta' && chunk.text) {
        const target = ensureAssistant(event.seq, event.time)
        activeAssistant = { ...target, reasoning: (target.reasoning ?? '') + chunk.text }
        messages[messages.length - 1] = activeAssistant
      }
    } else if (event.type === 'assistant/message') {
      const target = ensureAssistant(event.seq, event.time)
      const msg = event.data['message'] as { content?: Array<{ type?: string; text?: string }> } | undefined
      let text = ''
      let reasoning = ''
      for (const block of msg?.content ?? []) {
        if (block.type === 'text' && block.text) text += block.text
        else if (block.type === 'reasoning' && block.text) reasoning += block.text
      }
      activeAssistant = {
        ...target,
        text: text || target.text,
        reasoning: reasoning || target.reasoning,
        isStreaming: false,
      }
      messages[messages.length - 1] = activeAssistant
    } else if (event.type === 'tool/call') {
      const target = ensureAssistant(event.seq, event.time)
      const toolCalls = [
        ...(target.toolCalls ?? []),
        {
          callId: String(event.data['callId'] ?? event.seq),
          name: String(event.data['name'] ?? 'tool'),
          argumentsRaw: String(event.data['arguments'] ?? '{}'),
          status: 'running' as const,
        },
      ]
      activeAssistant = { ...target, toolCalls }
      messages[messages.length - 1] = activeAssistant
    } else if (event.type === 'tool/result') {
      const target = ensureAssistant(event.seq, event.time)
      const msg = event.data['message'] as { content?: Array<{ callId?: string; content?: unknown; isError?: boolean }> } | undefined
      const block = msg?.content?.[0]
      const callId = block?.callId
      const isError = Boolean(event.data['error'] || block?.isError)
      const output = typeof block?.content === 'string' ? block.content : JSON.stringify(block?.content ?? '', null, 2)
      const toolCalls = (target.toolCalls ?? []).map(tc =>
        tc.callId === callId
          ? { ...tc, status: isError ? ('failed' as const) : ('completed' as const), output, isError }
          : tc,
      )
      activeAssistant = { ...target, toolCalls }
      messages[messages.length - 1] = activeAssistant
    } else if (event.type === 'todo/write') {
      const list = event.data['todos'] as TodoEntry[] | undefined
      if (Array.isArray(list)) todos = list
    } else if (event.type === 'turn/end') {
      if (activeAssistant) {
        activeAssistant = { ...activeAssistant, isStreaming: false }
        messages[messages.length - 1] = activeAssistant
        activeAssistant = undefined
      }
      const reason = event.data['reason'] as { kind?: string; error?: { message?: string } } | undefined
      if (reason?.kind === 'error') {
        messages.push({
          id: `err-${event.seq}`,
          seq: event.seq,
          role: 'system-notice',
          noticeKind: 'error',
          time: event.time,
          text: reason.error?.message ?? 'Turn failed with an error.',
        })
      } else if (reason?.kind === 'max-tokens') {
        messages.push({
          id: `max-${event.seq}`,
          seq: event.seq,
          role: 'system-notice',
          noticeKind: 'max-tokens',
          time: event.time,
          text: '回答已在单次输出上限处停止，可发送“继续”接着输出。',
        })
      }
    }
  }

  if (!running) finishReplayedAcpReply()
  return { messages, todos }
}

export const useHubStore = defineStore('hub', () => {
  const savedBaseUrl = localStorage.getItem('dsh_hub_url') ?? ''
  const savedToken = localStorage.getItem('dsh_hub_token') ?? ''
  localStorage.removeItem('dsh_hub_demo')

  const hubBaseUrl = ref(savedBaseUrl)
  const webToken = ref(savedToken)
  const hubConnected = ref(false)
  const connectionError = ref<string | undefined>()

  const authChecked = ref(false)
  const authRequiresLogin = ref(false)
  const userAuthEnabled = ref(false)
  const hasUsers = ref(true)
  const currentUser = ref<PublicUserView | null>(null)
  const usersList = ref<PublicUserView[]>([])
  const apiKeys = ref<ApiKeyInfo[]>([])
  const configApiKeyCount = ref(0)

  const client = new HubClient({ baseUrl: hubBaseUrl.value, token: webToken.value }, notifyNodeOffline, handleAuthExpired)
  let stopEvents: (() => void) | undefined
  let homeRedirectTimer: ReturnType<typeof setTimeout> | undefined
  let offlineNoticeTimer: ReturnType<typeof setTimeout> | undefined
  const offlineNotifiedNodeIds = new Set<string>()

  const nodes = ref<HubNodeInfo[]>([])
  const sessionsMap = ref<Map<string, HubSessionView>>(new Map())
  const coordinatorMessages = ref<CoordinatorMessage[]>([])
  const coordinatorBusy = ref(false)
  let coordinatorRequest: AbortController | undefined
  let coordinatorMessageSeq = 0

  const activeSessionKey = ref<string | null>(null)
  const coordinatorDispatchedKeys = ref<Set<string>>(new Set())
  const showOfflineNotice = ref(false)
  const homeRedirectNotice = ref<string | undefined>()
  const statusFilter = ref<'all' | SessionStatusCategory>('all')
  const serverFilter = ref<string>('all')
  const searchQuery = ref('')
  const isDrawerOpen = ref(false)

  const sessions = computed(() => {
    return [...sessionsMap.value.values()]
      .filter(s => !s.blank)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  })

  const searchedSessions = computed(() => {
    const q = searchQuery.value.trim().toLowerCase()
    return sessions.value.filter((s) => {
      if (serverFilter.value !== 'all' && s.serverId !== serverFilter.value) return false
      if (!q) return true
      return (
        (s.title ?? '').toLowerCase().includes(q)
        || s.serverName.toLowerCase().includes(q)
        || (s.cwd ?? '').toLowerCase().includes(q)
        || s.summaryText.toLowerCase().includes(q)
      )
    })
  })

  const filteredSessions = computed(() => searchedSessions.value.filter((session) =>
    statusFilter.value === 'all' || session.statusCategory === statusFilter.value,
  ))

  // The home canvas is a title-oriented view. The raw `sessions` collection is
  // intentionally kept intact for switching to and opening every session.
  const sessionTitleGroups = computed(() => groupSessionsByTitle(searchedSessions.value))

  // Filter individual sessions first so a match isn't hidden behind a newer
  // member that doesn't match (e.g. an older session with a pending approval).
  const filteredSessionGroups = computed(() => statusFilter.value === 'all'
    ? sessionTitleGroups.value
    : groupSessionsByTitle(filteredSessions.value),
  )

  const activeSession = computed(() =>
    activeSessionKey.value ? sessionsMap.value.get(activeSessionKey.value) ?? null : null,
  )

  watch(() => activeSession.value?.serverId, dismissOfflineNotice, { flush: 'sync' })
  onScopeDispose(() => {
    stopEvents?.()
    dismissOfflineNotice()
    cancelHomeRedirect()
  })

  const statusCounts = computed(() => {
    const base = serverFilter.value === 'all'
      ? sessions.value
      : sessions.value.filter(s => s.serverId === serverFilter.value)
    return {
      all: base.length,
      running: base.filter(s => s.statusCategory === 'running').length,
      pending: base.filter(s => s.statusCategory === 'pending').length,
      error: base.filter(s => s.statusCategory === 'error').length,
      idle: base.filter(s => s.statusCategory === 'idle').length,
    }
  })

  const titleGroupStatusCounts = computed(() => {
    const base = sessionTitleGroups.value
    const hasStatus = (status: SessionStatusCategory) =>
      (group: (typeof base)[number]) => group.sessions.some(session => session.statusCategory === status)
    return {
      all: base.length,
      running: base.filter(hasStatus('running')).length,
      pending: base.filter(hasStatus('pending')).length,
      error: base.filter(hasStatus('error')).length,
    }
  })

  const onlineNodesCount = computed(() => nodes.value.filter(n => n.status === 'online').length)

  const avatarMood = computed<SessionStatusCategory>(() => {
    if (statusCounts.value.error > 0) return 'error'
    if (statusCounts.value.pending > 0) return 'pending'
    if (statusCounts.value.running > 0) return 'running'
    return 'idle'
  })

  const moodSubtitle = computed(() => {
    switch (avatarMood.value) {
      case 'running':
        return `${statusCounts.value.running} 个任务执行中`
      case 'pending':
        return `${statusCounts.value.pending} 项操作待确认`
      case 'error':
        return `${statusCounts.value.error} 项异常需处理`
      default:
        return `${onlineNodesCount.value}/${nodes.value.length} 台服务器在线`
    }
  })

  function upsertSessionFromSummary(s: HubSessionSummary): HubSessionView {
    const k = sessionKey(s.serverId, s.sessionId)
    const existing = sessionsMap.value.get(k)
    const statusCategory = deriveStatusCategory({
      running: s.running,
      pendingApproval: existing?.pendingApproval,
      pendingQuestion: existing?.pendingQuestion,
      lastError: existing?.lastError,
    })
    const view: HubSessionView = {
      ...existing,
      ...s,
      key: k,
      icon: existing?.icon ?? deriveIcon(s.cwd, s.origin),
      category: s.agentPreset ? `Preset · ${s.agentPreset}` : (s.origin === 'subagent' ? '子代理' : 'DSH 会话'),
      modelLabel: existing?.models?.current
        ? `${existing.models.current.model}`
        : (existing?.modelLabel ?? 'dsh-agent'),
      summaryText: existing?.summaryText || (s.cwd ? `工作目录：${s.cwd}` : `Session ${s.sessionId.slice(0, 8)}`),
      stepLabel: s.running ? '运行中…' : (existing?.stepLabel ?? '就绪'),
      statusCategory,
      queue: existing?.queue ?? [],
      jobs: existing?.jobs ?? [],
      todos: existing?.todos ?? [],
      messages: existing?.messages ?? [],
      hasMoreHistory: existing?.hasMoreHistory ?? false,
      historyLoaded: existing?.historyLoaded ?? false,
    }
    sessionsMap.value.set(k, view)
    return view
  }

  function dismissOfflineNotice(): void {
    showOfflineNotice.value = false
    if (offlineNoticeTimer) {
      clearTimeout(offlineNoticeTimer)
      offlineNoticeTimer = undefined
    }
  }

  function notifyNodeOffline(serverId: string): void {
    if (activeSession.value?.serverId !== serverId || offlineNotifiedNodeIds.has(serverId)) return
    offlineNotifiedNodeIds.add(serverId)
    showOfflineNotice.value = true
    if (offlineNoticeTimer) clearTimeout(offlineNoticeTimer)
    offlineNoticeTimer = setTimeout(dismissOfflineNotice, 4000)
  }

  function clearConnectionState(): void {
    stopEvents?.()
    stopEvents = undefined
    closeActiveSession()
    nodes.value = []
    sessionsMap.value.clear()
    resetCoordinatorView()
    offlineNotifiedNodeIds.clear()
    hubConnected.value = false
    dismissOfflineNotice()
  }

  function cancelHomeRedirect(): void {
    if (homeRedirectTimer !== undefined) clearTimeout(homeRedirectTimer)
    homeRedirectTimer = undefined
    homeRedirectNotice.value = undefined
  }

  function redirectToHome(message: string): void {
    if (homeRedirectNotice.value) {
      homeRedirectNotice.value = message
      return
    }
    clearConnectionState()
    homeRedirectNotice.value = message
    const base = resolveEffectiveBaseUrl('')
    const home = base ? `${base}/` : '/'
    homeRedirectTimer = setTimeout(() => {
      homeRedirectTimer = undefined
      if (typeof location !== 'undefined' && typeof location.replace === 'function') {
        location.replace(home)
      }
    }, 1000)
  }

  function handleAuthExpired(): void {
    const hadSession = Boolean(webToken.value || currentUser.value)
    if (hadSession) {
      webToken.value = ''
      localStorage.removeItem('dsh_hub_token')
      client.updateConfig({ baseUrl: hubBaseUrl.value, token: '' })
      currentUser.value = null
      redirectToHome('登录状态已失效，正在返回首页…')
      connectionError.value = '登录状态已失效，请重新登录或检查 Token'
    }
    authRequiresLogin.value = true
  }

  function handleUnexpectedDisconnect(): void {
    connectionError.value = 'Mais 连接已断开'
    redirectToHome('连接已断开，正在返回首页…')
  }

  function syncServerDisplayName(serverId: string, displayName: string): void {
    for (const [k, s] of sessionsMap.value.entries()) {
      if (s.serverId === serverId && s.serverName !== displayName) {
        sessionsMap.value.set(k, { ...s, serverName: displayName })
      }
    }
  }

  function applyDownlinkEvent(event: HubDownlinkEvent): void {
    if (event.channel === 'hub') {
      if (event.frame.type === 'hub/node-status') {
        const incoming = event.frame.node
        const idx = nodes.value.findIndex(n => n.serverId === incoming.serverId)
        const previous = nodes.value[idx]
        if (incoming.status === 'online' && (previous?.status !== 'online' || previous.connectedAt !== incoming.connectedAt)) {
          offlineNotifiedNodeIds.delete(incoming.serverId)
        }
        if (incoming.status === 'offline' && previous && previous.status !== 'offline') {
          notifyNodeOffline(incoming.serverId)
        }
        if (idx >= 0) nodes.value[idx] = incoming
        else nodes.value.push(incoming)
        syncServerDisplayName(incoming.serverId, incoming.displayName)
      } else if (event.frame.type === 'hub/node-removed') {
        const removedServerId = event.frame.serverId
        offlineNotifiedNodeIds.delete(removedServerId)
        nodes.value = nodes.value.filter(n => n.serverId !== removedServerId)
        for (const [k, v] of sessionsMap.value.entries()) {
          if (v.serverId === removedServerId) {
            sessionsMap.value.delete(k)
            clearCoordinatorDispatched(k)
          }
        }
        if (activeSession.value?.serverId === removedServerId) {
          activeSessionKey.value = null
        }
      }
      return
    }

    if (event.channel === 'host') {
      const f = event.frame
      if (f['type'] === 'host/session-added') {
        const node = nodes.value.find(n => n.serverId === event.serverId)
        upsertSessionFromSummary({
          serverId: event.serverId,
          serverName: node?.displayName ?? event.serverId,
          sessionId: String(f['sessionId']),
          updatedAt: Date.now(),
          running: false,
          blank: Boolean(f['blank']),
          cwd: typeof f['cwd'] === 'string' ? f['cwd'] : undefined,
          agentPreset: typeof f['agentPreset'] === 'string' ? f['agentPreset'] : undefined,
          parentSessionId: typeof f['parentSessionId'] === 'string' ? f['parentSessionId'] : undefined,
          origin: f['origin'] === 'subagent' ? 'subagent' : undefined,
        })
      } else if (f['type'] === 'host/session-status') {
        const k = sessionKey(event.serverId, String(f['sessionId']))
        const cur = sessionsMap.value.get(k)
        if (cur) {
          const running = Boolean(f['running'])
          const nextStatus = deriveStatusCategory({
            running,
            pendingApproval: cur.pendingApproval,
            pendingQuestion: cur.pendingQuestion,
            lastError: running ? undefined : cur.lastError,
          })
          if (nextStatus !== 'running') {
            clearCoordinatorDispatched(k)
          }
          sessionsMap.value.set(k, {
            ...cur,
            running,
            blank: running ? false : cur.blank,
            lastError: running ? undefined : cur.lastError,
            stepLabel: running ? '运行中…' : '空闲',
            statusCategory: nextStatus,
          })
        }
      } else if (f['type'] === 'host/agent-error') {
        const k = sessionKey(event.serverId, String(f['sessionId']))
        clearCoordinatorDispatched(k)
        const cur = sessionsMap.value.get(k)
        if (cur) {
          const err = String(f['message'] ?? 'Agent error')
          sessionsMap.value.set(k, {
            ...cur,
            running: false,
            lastError: err,
            summaryText: err,
            statusCategory: 'error',
          })
        }
      } else if (f['type'] === 'host/session-removed') {
        sessionsMap.value.delete(sessionKey(event.serverId, String(f['sessionId'])))
      }
      return
    }

    if (event.channel === 'mux') {
      const f = event.frame
      const sid = typeof f['sessionId'] === 'string' ? f['sessionId'] : undefined
      if (!sid) return
      const k = sessionKey(event.serverId, sid)
      const cur = sessionsMap.value.get(k)
      if (!cur) return

      if (f['type'] === 'approval/requested') {
        const approval: PendingApproval = {
          rpcId: event.rpcId,
          approvalId: String(f['approvalId']),
          sessionId: sid,
          toolName: String(f['toolName'] ?? 'tool'),
          callId: typeof f['callId'] === 'string' ? f['callId'] : undefined,
          reason: typeof f['reason'] === 'string' ? f['reason'] : undefined,
        }
        sessionsMap.value.set(k, {
          ...cur,
          pendingApproval: approval,
          statusCategory: 'pending',
          stepLabel: '等待权限审批',
        })
      } else if (f['type'] === 'approval/resolved') {
        sessionsMap.value.set(k, {
          ...cur,
          pendingApproval: undefined,
          statusCategory: deriveStatusCategory({
            running: cur.running,
            pendingQuestion: cur.pendingQuestion,
            lastError: cur.lastError,
          }),
        })
      } else if (f['type'] === 'question/requested') {
        const question: PendingQuestion = {
          rpcId: event.rpcId,
          sessionId: sid,
          questions: (f['questions'] as PendingQuestion['questions']) ?? [],
        }
        sessionsMap.value.set(k, {
          ...cur,
          pendingQuestion: question,
          statusCategory: 'pending',
          stepLabel: '等待回答问题',
        })
      } else if (f['type'] === 'question/resolved') {
        sessionsMap.value.set(k, {
          ...cur,
          pendingQuestion: undefined,
          statusCategory: deriveStatusCategory({
            running: cur.running,
            pendingApproval: cur.pendingApproval,
            lastError: cur.lastError,
          }),
        })
      } else if (f['type'] === 'session/queue') {
        const rawItems = (f['items'] as Array<{ id: string; placement: 'queued' | 'steering' | 'context'; message?: { content?: unknown } }>) ?? []
        const queue: QueuedMessageItem[] = rawItems
          .filter(i => i.placement !== 'context')
          .map(i => ({
            id: i.id,
            placement: i.placement,
            text: extractTextFromBlocks(i.message?.content),
          }))
        sessionsMap.value.set(k, { ...cur, queue })
      } else if (f['type'] === 'session/jobs') {
        const jobs = (f['jobs'] as BackgroundJobItem[]) ?? []
        sessionsMap.value.set(k, { ...cur, jobs })
      } else if (f['type'] === 'session/projection') {
        if (f['key'] === 'title' && typeof f['value'] === 'string') {
          sessionsMap.value.set(k, { ...cur, title: f['value'] })
        }
      } else if (f['type'] === 'session/event') {
        const ev = f['event'] as { seq: number; time: number; type: string; data: Record<string, unknown> }
        const isChunk = ev.type === 'assistant/chunk'
        const alreadyHaveSeq = !isChunk && Boolean(ev.seq) && cur.messages.some(m => m.seq === ev.seq)
        const nextMessages = [...cur.messages]
        let nextTodos = cur.todos
        if (!alreadyHaveSeq) {
          const folded = foldRawEventsToTimeline([{ event: ev }])
          if (folded.todos.length > 0) nextTodos = folded.todos
          for (const item of folded.messages) {
            const last = nextMessages[nextMessages.length - 1]
            if (item.role === 'assistant' && last?.role === 'assistant' && (last.isStreaming || cur.running)) {
              nextMessages[nextMessages.length - 1] = {
                ...last,
                seq: item.seq || last.seq,
                text: item.text
                  ? (ev.type === 'assistant/message' ? item.text : last.text + item.text)
                  : last.text,
                reasoning: item.reasoning
                  ? (ev.type === 'assistant/message' ? item.reasoning : (last.reasoning ?? '') + item.reasoning)
                  : last.reasoning,
                toolCalls: item.toolCalls?.length
                  ? mergeToolCalls(last.toolCalls ?? [], item.toolCalls)
                  : last.toolCalls,
                isStreaming: item.isStreaming,
              }
            } else {
              nextMessages.push(item)
            }
          }
        }
        if (ev.type === 'turn/end' && nextMessages.length > 0) {
          const tail = nextMessages[nextMessages.length - 1]
          if (tail?.role === 'assistant' && tail.isStreaming) {
            nextMessages[nextMessages.length - 1] = { ...tail, isStreaming: false }
          }
        }
        const lastMsg = nextMessages[nextMessages.length - 1]
        const nextRunning = ev.type === 'turn/start'
          ? true
          : ev.type === 'turn/end'
            ? false
            : cur.running
        const nextStatus = deriveStatusCategory({
          running: nextRunning,
          pendingApproval: cur.pendingApproval,
          pendingQuestion: cur.pendingQuestion,
          lastError: nextRunning ? undefined : cur.lastError,
        })
        if (nextStatus !== 'running') {
          clearCoordinatorDispatched(k)
        }
        sessionsMap.value.set(k, {
          ...cur,
          blank: false,
          running: nextRunning,
          statusCategory: nextStatus,
          stepLabel: nextRunning ? '运行中…' : (ev.type === 'turn/end' ? '空闲' : cur.stepLabel),
          updatedAt: ev.time || Date.now(),
          messages: nextMessages,
          todos: nextTodos,
          summaryText: lastMsg?.text ? lastMsg.text.slice(0, 120) : cur.summaryText,
        })
      }
      return
    }

    if (event.channel === 'acp') {
      const sid = event.notification.sessionId
      if (!sid) return
      const k = sessionKey(event.serverId, sid)
      const node = nodes.value.find(n => n.serverId === event.serverId)
      const cur = sessionsMap.value.get(k) ?? upsertSessionFromSummary({
        serverId: event.serverId,
        serverName: node?.displayName ?? event.serverId,
        sessionId: sid,
        updatedAt: Date.now(),
        running: false,
        blank: false,
      })
      sessionsMap.value.set(k, applyAcpSessionUpdate(cur, event.notification))
    }
  }

  function mergeToolCalls(
    existing: NonNullable<ChatTimelineNode['toolCalls']>,
    incoming: NonNullable<ChatTimelineNode['toolCalls']>,
  ): NonNullable<ChatTimelineNode['toolCalls']> {
    const next = [...existing]
    for (const item of incoming) {
      const idx = next.findIndex(x => x.callId === item.callId)
      if (idx >= 0) {
        next[idx] = { ...next[idx], ...item, name: item.name === 'tool' ? next[idx]!.name : item.name }
      } else {
        next.push(item)
      }
    }
    return next
  }

  async function connectHub(options?: { baseUrl?: string; token?: string }): Promise<void> {
    if (options?.baseUrl !== undefined && options.baseUrl !== hubBaseUrl.value) {
      offlineNotifiedNodeIds.clear()
      dismissOfflineNotice()
    }
    if (options?.baseUrl !== undefined) {
      hubBaseUrl.value = options.baseUrl
      localStorage.setItem('dsh_hub_url', options.baseUrl)
    }
    if (options?.token !== undefined) {
      webToken.value = options.token
      localStorage.setItem('dsh_hub_token', options.token)
    }

    cancelHomeRedirect()
    stopEvents?.()
    stopEvents = undefined
    connectionError.value = undefined

    if (options?.baseUrl !== undefined || options?.token !== undefined) resetCoordinatorView()
    client.updateConfig({ baseUrl: hubBaseUrl.value, token: webToken.value })
    try {
      const authStatus = await client.fetchAuthStatus()
      if (homeRedirectNotice.value) return
      authChecked.value = true
      userAuthEnabled.value = authStatus.userAuthEnabled
      hasUsers.value = authStatus.hasUsers
      if (authStatus.userAuthEnabled && !authStatus.user && !webToken.value) {
        hubConnected.value = false
        handleAuthExpired()
        return
      }

      currentUser.value = authStatus.user
      authRequiresLogin.value = false
      const [nodeList, sessionRes] = await Promise.all([
        client.fetchNodes(),
        client.fetchSessions(),
      ])
      if (homeRedirectNotice.value) return
      nodes.value = nodeList
      sessionsMap.value.clear()
      for (const s of sessionRes.items) {
        upsertSessionFromSummary(s)
      }
      hubConnected.value = true
      stopEvents = client.connectEvents(applyDownlinkEvent, (connected) => {
        hubConnected.value = connected
      }, handleUnexpectedDisconnect)
    } catch (error) {
      authChecked.value = true
      hubConnected.value = false
      const status = (error as { status?: number })?.status
      if (status === 401 || homeRedirectNotice.value) return
      connectionError.value = error instanceof Error ? error.message : String(error)
    }
  }

  async function setupInitialAdmin(payload: { username: string; password: string; displayName?: string }): Promise<void> {
    client.updateConfig({ baseUrl: hubBaseUrl.value, token: webToken.value })
    const res = await client.setupAdmin(payload)
    webToken.value = res.token
    localStorage.setItem('dsh_hub_token', res.token)
    currentUser.value = res.user
    hasUsers.value = true
    authRequiresLogin.value = false
    await connectHub()
  }

  async function loginWithPassword(username: string, password: string): Promise<void> {
    client.updateConfig({ baseUrl: hubBaseUrl.value, token: '' })
    const res = await client.login({ username, password })
    webToken.value = res.token
    localStorage.setItem('dsh_hub_token', res.token)
    currentUser.value = res.user
    authRequiresLogin.value = false
    await connectHub()
  }

  async function logoutUser(): Promise<void> {
    clearConnectionState()
    await client.logout().catch(() => undefined)
    webToken.value = ''
    localStorage.removeItem('dsh_hub_token')
    currentUser.value = null
    await connectHub()
  }

  async function fetchUsersList(): Promise<void> {
    usersList.value = await client.listUsers()
  }

  async function createHubUser(payload: { username: string; password: string; displayName?: string; role: 'admin' | 'user' }): Promise<void> {
    await client.createUser(payload)
    await fetchUsersList()
  }

  async function deleteHubUser(username: string): Promise<void> {
    await client.deleteUser(username)
    await fetchUsersList()
  }

  async function changeOwnPassword(currentPassword: string, newPassword: string): Promise<void> {
    await client.changePassword({ currentPassword, newPassword })
  }

  async function refreshAll(): Promise<void> {
    const [nodeList, sessionRes] = await Promise.all([
      client.fetchNodes(),
      client.fetchSessions(),
    ])
    nodes.value = nodeList
    for (const s of sessionRes.items) {
      upsertSessionFromSummary(s)
    }
  }

  async function openSession(serverId: string, sessionId: string): Promise<void> {
    const k = sessionKey(serverId, sessionId)
    activeSessionKey.value = k
    const cur = sessionsMap.value.get(k)
    if (!cur) return

    if (!cur.historyLoaded && !cur.historyLoading) {
      sessionsMap.value.set(k, {
        ...cur,
        historyLoading: true,
        historyError: undefined,
      })
      try {
        const [history, models, presetsRes] = await Promise.all([
          client.callRpc<{
            events: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>
            hasMore: boolean
          }>(serverId, 'session.history', { sessionId, maxMessages: 50 }),
          client.callRpc<SessionModelsSnapshot>(serverId, 'session.models', { sessionId }).catch(() => undefined),
          client.callRpc<{ presets: AgentPresetItem[] }>(serverId, 'agentPreset.list', {}).catch(() => undefined),
        ])
        const earliestSeq = history.events[0]?.event.seq
        const latest = sessionsMap.value.get(k) ?? cur
        const folded = foldRawEventsToTimeline(history.events, latest.running)
        sessionsMap.value.set(k, {
          ...latest,
          messages: folded.messages,
          todos: folded.todos.length > 0 ? folded.todos : latest.todos,
          hasMoreHistory: history.hasMore,
          earliestSeq,
          historyLoaded: true,
          historyLoading: false,
          historyError: undefined,
          models: models ?? latest.models,
          modelLabel: models?.current.model ?? latest.modelLabel,
          presets: presetsRes?.presets ?? latest.presets,
        })
      } catch (err) {
        const latest = sessionsMap.value.get(k) ?? cur
        sessionsMap.value.set(k, {
          ...latest,
          historyLoading: false,
          historyError: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  async function loadOlderHistory(): Promise<void> {
    const cur = activeSession.value
    if (!cur || !cur.hasMoreHistory || cur.earliestSeq === undefined || cur.historyLoading) return
    sessionsMap.value.set(cur.key, {
      ...cur,
      historyLoading: true,
    })
    try {
      const history = await client.callRpc<{
        events: Array<{ event: { seq: number; time: number; type: string; data: Record<string, unknown> } }>
        hasMore: boolean
      }>(cur.serverId, 'session.history', {
        sessionId: cur.sessionId,
        beforeSeq: cur.earliestSeq,
        maxMessages: 50,
      })
      const folded = foldRawEventsToTimeline(history.events, false)
      const latest = sessionsMap.value.get(cur.key) ?? cur
      sessionsMap.value.set(cur.key, {
        ...latest,
        messages: [...folded.messages, ...latest.messages],
        hasMoreHistory: history.hasMore,
        earliestSeq: history.events[0]?.event.seq ?? latest.earliestSeq,
        historyLoading: false,
      })
    } catch (err) {
      const latest = sessionsMap.value.get(cur.key) ?? cur
      sessionsMap.value.set(cur.key, {
        ...latest,
        historyLoading: false,
      })
      throw err
    }
  }

  function closeActiveSession(): void {
    isDrawerOpen.value = false
    activeSessionKey.value = null
  }

  async function sendPrompt(text: string, mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const cur = activeSession.value
    const trimmed = text.trim()
    if (!cur || !trimmed) return

    try {
      await client.callRpc(cur.serverId, 'session.prompt', {
        sessionId: cur.sessionId,
        mode,
        content: [{ type: 'text', text: trimmed }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })
    } catch (error) {
      const latest = sessionsMap.value.get(cur.key)
      const msg = error instanceof Error ? error.message : String(error)
      if (latest) {
        sessionsMap.value.set(cur.key, {
          ...latest,
          messages: [
            ...latest.messages,
            {
              id: `send-err-${Date.now()}`,
              seq: 0,
              role: 'system-notice',
              noticeKind: 'error',
              time: Date.now(),
              text: `发送失败：${msg}`,
            },
          ],
        })
      }
      throw error
    }
  }

  async function cancelActiveSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await client.callRpc(cur.serverId, 'session.cancel', { sessionId: cur.sessionId })
  }

  async function updateQueueItem(itemId: string, action: { kind: 'remove' | 'steer' } | { kind: 'edit'; text: string }): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    const wireAction = action.kind === 'edit'
      ? { kind: 'edit', content: [{ type: 'text', text: action.text }] }
      : { kind: action.kind }
    await client.callRpc(cur.serverId, 'session.updateQueue', {
      sessionId: cur.sessionId,
      itemId,
      action: wireAction,
    })
  }

  async function respondApproval(outcome: 'allowed-once' | 'rejected'): Promise<void> {
    const cur = activeSession.value
    if (!cur?.pendingApproval) return
    const appr = cur.pendingApproval

    await client.respond(cur.serverId, appr.rpcId, 'approval', {
      sessionId: cur.sessionId,
      approvalId: appr.approvalId,
      outcome,
    })
  }

  async function respondQuestion(answers: Record<string, { selected?: string[]; custom?: string }>): Promise<void> {
    const cur = activeSession.value
    if (!cur?.pendingQuestion) return
    const q = cur.pendingQuestion

    await client.respond(cur.serverId, q.rpcId, 'question', {
      sessionId: cur.sessionId,
      answer: { answers },
    })
  }

  async function retryErroredSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await sendPrompt('请重试上一步操作')
  }

  async function selectModel(provider: string, model: string): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await client.callRpc(cur.serverId, 'session.selectModel', {
      sessionId: cur.sessionId,
      provider,
      model,
    })
    sessionsMap.value.set(cur.key, { ...cur, modelLabel: model })
  }

  async function selectPreset(agentPreset: string): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await client.callRpc(cur.serverId, 'agentPreset.select', {
      sessionId: cur.sessionId,
      agentPreset,
    })
    sessionsMap.value.set(cur.key, {
      ...cur,
      agentPreset,
      category: `Preset · ${agentPreset}`,
    })
  }

  async function forkActiveSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    const { sessionId } = await client.callRpc<{ sessionId: string }>(cur.serverId, 'session.fork', {
      sessionId: cur.sessionId,
    })
    await refreshAll()
    await openSession(cur.serverId, sessionId)
  }

  async function renameActiveSession(title: string): Promise<void> {
    const cur = activeSession.value
    const trimmed = title.trim()
    if (!cur || !trimmed) return
    await client.callRpc(cur.serverId, 'session.rename', {
      sessionId: cur.sessionId,
      title: trimmed,
    })
    sessionsMap.value.set(cur.key, { ...cur, title: trimmed })
  }

  async function createNewSession(params: { serverId: string; cwd: string; agentPreset?: string }): Promise<void> {
    const created = await client.callRpc<{ sessionId: string; agentPreset?: string }>(
      params.serverId,
      'session.create',
      { cwd: params.cwd, agentPreset: params.agentPreset },
    )
    const node = nodes.value.find(n => n.serverId === params.serverId)
    const view = upsertSessionFromSummary({
      serverId: params.serverId,
      serverName: node?.displayName ?? params.serverId,
      sessionId: created.sessionId,
      updatedAt: Date.now(),
      running: false,
      blank: false,
      cwd: params.cwd,
      agentPreset: created.agentPreset,
    })
    await openSession(params.serverId, view.sessionId)
  }

  async function listRemoteDirectory(serverId: string, path?: string): Promise<DirectoryListing> {
    return client.callRpc<DirectoryListing>(serverId, 'host.listDirectory', path ? { path } : {})
  }

  async function fetchServerPresets(serverId: string): Promise<AgentPresetItem[]> {
    const res = await client.callRpc<{ presets: AgentPresetItem[] }>(serverId, 'agentPreset.list', {})
    return res.presets ?? []
  }

  async function exportActiveSession(): Promise<void> {
    const cur = activeSession.value
    if (!cur) return
    await client.downloadSessionExport(cur.serverId, cur.sessionId)
  }

  async function addForwardServer(payload: {
    serverId: string
    displayName?: string
    url: string
    token: string
    tags?: string[]
  }): Promise<void> {
    const node = await client.addForwardNode(payload)
    const idx = nodes.value.findIndex(n => n.serverId === node.serverId)
    if (idx >= 0) nodes.value[idx] = node
    else nodes.value.push(node)
  }

  async function renameServer(serverId: string, displayName: string): Promise<void> {
    const trimmed = displayName.trim()
    if (!trimmed) return
    const updated = await client.renameNode(serverId, trimmed)
    const idx = nodes.value.findIndex(n => n.serverId === serverId)
    if (idx >= 0) nodes.value[idx] = updated
    else nodes.value.push(updated)
    syncServerDisplayName(serverId, updated.displayName)
    apiKeys.value = apiKeys.value.map(k =>
      k.nodeId === serverId ? { ...k, displayName: updated.displayName } : k,
    )
  }

  async function removeServer(serverId: string): Promise<void> {
    await client.removeNode(serverId)
    offlineNotifiedNodeIds.delete(serverId)
    nodes.value = nodes.value.filter(n => n.serverId !== serverId)
    for (const [k, v] of sessionsMap.value.entries()) {
      if (v.serverId === serverId) {
        sessionsMap.value.delete(k)
        clearCoordinatorDispatched(k)
      }
    }
    if (activeSession.value?.serverId === serverId) {
      activeSessionKey.value = null
    }
    if (serverFilter.value === serverId) serverFilter.value = 'all'
  }

  async function fetchApiKeys(): Promise<void> {
    const res = await client.listApiKeys()
    apiKeys.value = res.keys
    configApiKeyCount.value = res.configKeyCount
  }

  async function createApiKey(payload: { name: string; displayName?: string; tags?: string[] }): Promise<{ apiKey: string; info: ApiKeyInfo }> {
    const created = await client.createApiKey(payload)
    await fetchApiKeys()
    return created
  }

  async function deleteApiKey(id: string): Promise<void> {
    await client.deleteApiKey(id)
    apiKeys.value = apiKeys.value.filter(k => k.id !== id)
  }

  async function revokeNodeTrust(serverId: string): Promise<void> {
    await client.revokeNodeTrust(serverId)
    await refreshAll()
  }

  function markCoordinatorDispatched(key: string): void {
    const next = new Set(coordinatorDispatchedKeys.value)
    next.add(key)
    coordinatorDispatchedKeys.value = next
  }

  function clearCoordinatorDispatched(key: string): void {
    if (!coordinatorDispatchedKeys.value.has(key)) return
    const next = new Set(coordinatorDispatchedKeys.value)
    next.delete(key)
    coordinatorDispatchedKeys.value = next
  }

  function resetCoordinatorView(): void {
    coordinatorRequest?.abort()
    coordinatorRequest = undefined
    coordinatorBusy.value = false
    coordinatorMessages.value = []
    coordinatorDispatchedKeys.value.clear()
  }

  async function sendCoordinatorDispatch(text: string): Promise<void> {
    const trimmed = text.trim()
    if (!trimmed || coordinatorBusy.value) return
    const controller = new AbortController()
    coordinatorRequest = controller
    coordinatorBusy.value = true
    const id = ++coordinatorMessageSeq
    coordinatorMessages.value.push({ id: `coord-u-${id}`, role: 'user', text: trimmed, time: Date.now() })
    let replyIndex: number | undefined
    try {
      await client.runCoordinator(trimmed, frame => {
        if (controller.signal.aborted) return
        if (frame.type === 'text') {
          if (replyIndex === undefined) {
            replyIndex = coordinatorMessages.value.length
            coordinatorMessages.value.push({ id: `coord-a-${id}`, role: 'assistant', text: frame.text, time: Date.now() })
          } else {
            const previous = coordinatorMessages.value[replyIndex]
            if (previous) coordinatorMessages.value[replyIndex] = { ...previous, text: previous.text + frame.text }
          }
        } else if (frame.type === 'worker') {
          const key = sessionKey(frame.serverId, frame.sessionId)
          if (frame.status === 'running') {
            const current = sessionsMap.value.get(key)
            if (current) {
              sessionsMap.value.set(key, { ...current, blank: false, running: true, statusCategory: 'running', stepLabel: '运行中…' })
            } else {
              upsertSessionFromSummary({ serverId: frame.serverId, sessionId: frame.sessionId,
                serverName: nodes.value.find(n => n.serverId === frame.serverId)?.displayName ?? frame.serverId,
                updatedAt: Date.now(), running: true, blank: false })
            }
            markCoordinatorDispatched(key)
          } else {
            const latest = sessionsMap.value.get(key)
            if (latest) sessionsMap.value.set(key, { ...latest, running: false, stepLabel: '空闲', statusCategory: deriveStatusCategory({ ...latest, running: false }) })
            clearCoordinatorDispatched(key)
          }
        }
      }, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) {
        const msg = error instanceof Error ? error.message : String(error)
        coordinatorMessages.value.push({ id: `coord-e-${id}`, role: 'assistant', badge: '未完成', text: msg, time: Date.now() })
      }
    } finally {
      if (coordinatorRequest === controller) {
        coordinatorRequest = undefined
        coordinatorBusy.value = false
        coordinatorDispatchedKeys.value.clear()
      }
    }
  }

  return {
    hubBaseUrl,
    webToken,
    hubConnected,
    connectionError,
    authChecked,
    authRequiresLogin,
    userAuthEnabled,
    hasUsers,
    currentUser,
    usersList,
    apiKeys,
    configApiKeyCount,
    nodes,
    sessions,
    filteredSessions,
    filteredSessionGroups,
    activeSession,
    activeSessionKey,
    coordinatorDispatchedKeys,
    statusFilter,
    serverFilter,
    searchQuery,
    statusCounts,
    titleGroupStatusCounts,
    onlineNodesCount,
    avatarMood,
    moodSubtitle,
    isDrawerOpen,
    showOfflineNotice,
    homeRedirectNotice,
    coordinatorMessages,
    coordinatorBusy,
    connectHub,
    setupInitialAdmin,
    loginWithPassword,
    logoutUser,
    fetchUsersList,
    createHubUser,
    deleteHubUser,
    changeOwnPassword,
    refreshAll,
    openSession,
    loadOlderHistory,
    closeActiveSession,
    dismissOfflineNotice,
    sendPrompt,
    cancelActiveSession,
    updateQueueItem,
    respondApproval,
    respondQuestion,
    retryErroredSession,
    selectModel,
    selectPreset,
    forkActiveSession,
    renameActiveSession,
    createNewSession,
    listRemoteDirectory,
    fetchServerPresets,
    exportActiveSession,
    addForwardServer,
    renameServer,
    removeServer,
    fetchApiKeys,
    createApiKey,
    deleteApiKey,
    revokeNodeTrust,
    sendCoordinatorDispatch,
  }
})
