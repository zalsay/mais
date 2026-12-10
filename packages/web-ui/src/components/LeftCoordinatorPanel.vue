<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CoordinatorExecutionStatus, MaisScheduleOutcome, MaisScheduleStatus, MaisTask, MaisTaskStatus, ReasoningEffort } from '@dsh-hub/protocol'
import { formatModelSwitchError, normalizeReasoningEffort } from '../utils/reasoningEffort.js'
import CoordinatorRunList from './CoordinatorRunList.vue'
import BotIcon from './BotIcon.vue'
import MaisBotThinkingPill from './MaisBotThinkingPill.vue'
import MaisGoalBar from './MaisGoalBar.vue'
import MaisInteractionCards from './MaisInteractionCards.vue'
import MaisQueueDock from './MaisQueueDock.vue'
import ReasoningEffortSlider from './ReasoningEffortSlider.vue'
import MaisNativeChatEntry from './MaisNativeChatEntry.vue'
import StudioSelect from './StudioSelect.vue'
import { formatCoordinatorThinkingLabel, resolveMentionAppearance } from '../utils/botWorkspace.js'
import { handleMarkdownClick, renderSafeMarkdown } from '../utils/markdown.js'
import { maisBotModelButtonTitle, maisBotModelSelector, maisBotModelStatusText } from '../utils/maisBotModel.js'
import type { MaisBotJoinedSession } from '../api/hubClient.js'
import { useHubStore } from '../stores/hubStore.js'
import type { HubSessionView, SessionStatusCategory } from '../types.js'
import { botTextColorStyle, nodeAvatarBoxStyle } from '../utils/botCatalog.js'
import { useResizableSidebar } from '../utils/resizableSidebar.js'

const props = withDefaults(defineProps<{ mobileOpen: boolean; desktopOpen?: boolean; expanded: boolean }>(), {
  desktopOpen: true,
})
const emit = defineEmits<{ close: []; openSession: [] }>()

const store = useHubStore()
const legacyMainChat = computed(() => store.maisNativeWeb.kind === 'legacy')
const nativeMainChat = computed(() => store.maisNativeWeb.kind === 'native')
const mainChatAvailable = computed(() => legacyMainChat.value || nativeMainChat.value)
let pagingMainHistory = false
const inputText = ref('')
const copiedUserId = ref('')
const editingUserId = ref<string | null>(null)
const editingUserDraft = ref('')
let copyUserResetTimer: ReturnType<typeof setTimeout> | undefined
const taskReference = ref<MaisTask>()
const view = ref<'chat' | 'tasks' | 'runs' | 'schedules'>('chat')
const views = [
  { id: 'chat', label: '对话' },
  { id: 'tasks', label: '任务板' },
  { id: 'runs', label: '派单记录' },
  { id: 'schedules', label: '计划' },
] as const
const taskLabels: Record<MaisTaskStatus, string> = {
  todo: '待办', in_progress: '进行中', blocked: '受阻', done: '已完成', cancelled: '已取消',
}
const turnLabels: Record<CoordinatorExecutionStatus, string> = {
  running: '处理中', completed: '已结束', failed: '失败', cancelled: '已取消',
  timed_out: '超时 · 结果待核实', unconfirmed: '结果未确认', context_unavailable: '原会话不可恢复',
}

const scheduleLabels: Record<MaisScheduleStatus, string> = {
  active: '已启用', paused: '待激活', cancelled: '已取消', finished: '不再调度',
}
const scheduleOutcomes: Record<MaisScheduleOutcome, string> = {
  ...turnLabels, skipped_busy: '主 Agent 忙，本次未执行', owner_unavailable: '账户不可用',
}

function refreshView(): void {
  if (view.value === 'tasks') void store.refreshCoordinatorTasks()
  if (view.value === 'runs') void store.refreshCoordinatorRuns()
  if (view.value === 'schedules') void store.refreshCoordinatorSchedules()
}

function selectView(id: typeof view.value): void {
  view.value = id
  refreshView()
}

async function askAboutTask(task: MaisTask): Promise<void> {
  taskReference.value = legacyMainChat.value ? task : undefined
  view.value = 'chat'
  if (mainChatAvailable.value) {
    await nextTick()
    composer.value?.focus()
  }
}

watch(() => props.expanded, expanded => {
  if (!expanded) view.value = 'chat'
  else if (store.hubConnected) void store.refreshMaisBotSessions()
})
watch(() => props.mobileOpen, open => {
  if (open && store.hubConnected) void store.refreshMaisBotSessions()
})
watch(() => store.coordinatorBusy, busy => { if (!busy) refreshView() })
watch(() => [store.currentUser?.username, store.currentUser?.createdAt, store.hubBaseUrl, store.webToken], () => {
  inputText.value = ''
  taskReference.value = undefined
  selectedAgentKey.value = null
  mentionMenuOpen.value = false
  mentionError.value = ''
  modelSelectError.value = ''
  view.value = 'chat'
})
const anchorEl = ref<HTMLElement | null>(null)
const threadEl = ref<HTMLElement | null>(null)
const composer = ref<HTMLInputElement | null>(null)

interface MentionAgentOption {
  readonly key: string
  readonly shareId?: string
  readonly serverId: string
  readonly sessionId?: string
  readonly label: string
  readonly displayName: string
  readonly serverName: string
  readonly modelLabel?: string
  readonly statusCategory: SessionStatusCategory
  readonly online: boolean
  readonly canSend: boolean
  readonly joined: boolean
  readonly source: 'config' | 'web'
  readonly updatedAt: number
}

const selectedAgentKey = ref<string | null>(null)
const mentionMenuOpen = ref(false)
const mentionOpenedByButton = ref(false)
const highlightedMentionIndex = ref(0)
const cursorOffset = ref(0)
const mentionError = ref('')

function formatRelativeTime(timestamp: number): string {
  if (!timestamp) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.floor(diffHour / 24)
  return `${diffDay} 天前`
}

const joinedAgents = computed<MentionAgentOption[]>(() => {
  return store.maisBotSessions
    .map((item): MentionAgentOption => {
      const liveSession = store.sessions.find(
        s => s.serverId === item.serverId && s.sessionId === item.sessionId,
      )
      const liveNode = store.nodes.find(n => n.serverId === item.serverId)
      const online = liveNode ? liveNode.status === 'online' : item.online
      return {
        key: `${item.serverId}::${item.sessionId}`,
        shareId: item.shareId,
        serverId: item.serverId,
        sessionId: item.sessionId,
        label: item.alias?.trim() || item.label,
        displayName: item.alias?.trim() || liveSession?.title || item.label || `Session ${item.sessionId.slice(0, 8)}`,
        serverName: liveSession?.serverName || liveNode?.displayName || item.serverId,
        modelLabel: liveSession?.modelLabel,
        statusCategory: liveSession?.statusCategory ?? 'idle',
        online,
        canSend: item.canSend,
        joined: true,
        source: item.source,
        updatedAt: liveSession?.updatedAt ?? 0,
      }
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || Number(b.online) - Number(a.online) || Number(b.canSend) - Number(a.canSend))
})

const selectableMentionAgents = computed<MentionAgentOption[]>(() => joinedAgents.value)

const selectedAgent = computed<MentionAgentOption | undefined>(() => (
  selectedAgentKey.value
    ? selectableMentionAgents.value.find(item => item.key === selectedAgentKey.value)
    : undefined
))

const modelSelectError = ref('')
const modelConfig = computed(() => store.maisBotModelConfig)
const modelSelector = computed(() => maisBotModelSelector(modelConfig.value))
const modelSelectorDisabled = computed(() => store.maisBotModelSaving || store.maisBotModelLoading || store.coordinatorBusy
  || Boolean(store.coordinatorActiveId) || modelSelector.value.disabled)
const modelSelectorStatus = computed(() =>
  maisBotModelStatusText(modelConfig.value, modelSelector.value, {
    saving: store.maisBotModelSaving,
    loading: store.maisBotModelLoading,
  }),
)
const modelButtonTitle = computed(() => maisBotModelButtonTitle(modelSelector.value, modelSelectorStatus.value))

const modelReasoningEffort = computed<ReasoningEffort>(() =>
  normalizeReasoningEffort(modelConfig.value?.reasoningEffort),
)

async function changeMaisBotModel(nextValue: string): Promise<void> {
  const requested = nextValue || null
  if (modelSelectorDisabled.value) return
  modelSelectError.value = ''
  try {
    await store.updateMaisBotModelConfig({
      action: 'select',
      model: requested,
      reasoningEffort: modelReasoningEffort.value,
    })
  } catch (error) {
    modelSelectError.value = formatModelSwitchError(error)
  }
}

async function changeMaisBotReasoningEffort(effort: ReasoningEffort): Promise<void> {
  if (modelSelectorDisabled.value) return
  const cfg = modelConfig.value
  const connectedTarget = (
    modelSelector.value.selected
    || cfg?.currentModel
    || cfg?.defaultModel
    || cfg?.serverDefaultModel
    || cfg?.models.find(m => m.available && m.selectable)?.id
    || null
  )
  const requested = cfg?.sessionConnected ? connectedTarget : (modelSelector.value.selected || null)
  modelSelectError.value = ''
  try {
    await store.updateMaisBotModelConfig({
      action: 'select',
      model: requested,
      reasoningEffort: effort,
    })
  } catch (error) {
    modelSelectError.value = formatModelSwitchError(error)
  }
}

watch(selectableMentionAgents, (list) => {
  if (selectedAgentKey.value && !list.some(item => item.key === selectedAgentKey.value)) {
    selectedAgentKey.value = null
  }
})

const mentionQueryMatch = computed<{ start: number; end: number; query: string } | null>(() => {
  const end = Math.min(cursorOffset.value, inputText.value.length)
  const prefix = inputText.value.slice(0, end)
  const match = prefix.match(/(?:^|[^A-Za-z0-9._-])@([^\s@]*)$/)
  if (!match) return null
  const atOffset = prefix.lastIndexOf('@')
  if (atOffset < 0) return null
  return { start: atOffset, end, query: match[1] ?? '' }
})

const filteredJoinedAgents = computed(() => {
  const q = mentionQueryMatch.value?.query.trim().toLowerCase() ?? ''
  if (!q) return selectableMentionAgents.value
  return selectableMentionAgents.value.filter(item => (
    item.displayName.toLowerCase().includes(q)
    || item.label.toLowerCase().includes(q)
    || item.serverName.toLowerCase().includes(q)
    || (item.sessionId?.toLowerCase().includes(q) ?? false)
  ))
})

watch(filteredJoinedAgents, (list) => {
  if (highlightedMentionIndex.value >= list.length) {
    highlightedMentionIndex.value = Math.max(0, list.length - 1)
  }
})

function syncCursor(): void {
  cursorOffset.value = composer.value?.selectionStart ?? inputText.value.length
}

function syncMentionFromInput(): void {
  syncCursor()
  if (mentionQueryMatch.value) {
    mentionMenuOpen.value = true
    mentionOpenedByButton.value = false
    highlightedMentionIndex.value = 0
    if (store.maisBotAccessAvailable === null && !store.maisBotSessionsLoading) {
      void store.refreshMaisBotSessions()
    }
  } else if (!mentionOpenedByButton.value) {
    mentionMenuOpen.value = false
  }
}

watch(inputText, () => {
  void nextTick(syncMentionFromInput)
})

function toggleMentionMenu(): void {
  mentionError.value = ''
  if (mentionMenuOpen.value) {
    mentionMenuOpen.value = false
    mentionOpenedByButton.value = false
    return
  }
  mentionOpenedByButton.value = true
  mentionMenuOpen.value = true
  highlightedMentionIndex.value = 0
  void store.refreshMaisBotSessions()
  void nextTick(() => composer.value?.focus())
}

function selectMentionAgent(agent: MentionAgentOption): void {
  mentionError.value = ''
  selectedAgentKey.value = agent.key
  const match = mentionQueryMatch.value
  if (match) {
    const before = inputText.value.slice(0, match.start)
    const after = inputText.value.slice(match.end)
    inputText.value = `${before}${after.replace(/^\s+/, before.endsWith(' ') || before === '' ? '' : ' ')}`
  }
  mentionMenuOpen.value = false
  mentionOpenedByButton.value = false
  void nextTick(() => {
    composer.value?.focus()
    syncCursor()
  })
}

function clearSelectedAgent(): void {
  selectedAgentKey.value = null
  mentionError.value = ''
  void nextTick(() => composer.value?.focus())
}

function handleComposerKeydown(event: KeyboardEvent): void {
  if (!mentionMenuOpen.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    mentionMenuOpen.value = false
    mentionOpenedByButton.value = false
    return
  }
  const list = filteredJoinedAgents.value
  if (list.length === 0) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    highlightedMentionIndex.value = (highlightedMentionIndex.value + 1) % list.length
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    highlightedMentionIndex.value = (highlightedMentionIndex.value - 1 + list.length) % list.length
  } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
    event.preventDefault()
    const picked = list[highlightedMentionIndex.value]
    if (picked) selectMentionAgent(picked)
  }
}

function handleOutsidePointerDown(event: PointerEvent): void {
  if (!mentionMenuOpen.value) return
  if (event.target instanceof Element && !event.target.closest('[data-mais-bot-mention]')) {
    mentionMenuOpen.value = false
    mentionOpenedByButton.value = false
  }
}

onMounted(() => {
  document.addEventListener('pointerdown', handleOutsidePointerDown)
  if (store.hubConnected) void store.refreshMaisBotSessions()
})

const sidebarEl = ref<HTMLElement | null>(null)
const {
  minWidth: sidebarMinWidth,
  resizing: resizingSidebar,
  sidebarWidth,
  sidebarStyle: coordinatorSidebarStyle,
  maxWidth: maxSidebarWidth,
  startResize: startSidebarResize,
  stopResize: stopSidebarResize,
  resetWidth: resetSidebarWidth,
  onResizerKeydown: onSidebarResizerKeydown,
} = useResizableSidebar({
  storageKey: 'dsh_workspace_sidebar_width',
  defaultWidth: 340,
  minWidth: 240,
  sidebarEl,
  isDisabled: () => props.expanded || (typeof window !== 'undefined' && window.innerWidth < 768),
  cssVar: '--coord-side-width',
})

onBeforeUnmount(() => {
  stopSidebarResize()
  threadResizeObserver?.disconnect()
  threadResizeObserver = undefined
  document.removeEventListener('pointerdown', handleOutsidePointerDown)
  if (copyUserResetTimer !== undefined) clearTimeout(copyUserResetTimer)
})

function openSession(session: { serverId: string; sessionId: string }): void {
  emit('openSession')
  void store.openSession(session.serverId, session.sessionId)
}

const runningWorkCards = computed(() =>
  store.sessions.filter(
    s => s.statusCategory === 'running' && store.coordinatorDispatchedKeys.has(s.key),
  ),
)

const coordinatorThinkingActive = computed(() =>
  nativeMainChat.value
    ? (store.nativeChat.running || store.nativeChat.submitting)
      && !store.nativeChat.pendingQuestion
      && !store.nativeChat.pendingApproval
    : store.coordinatorBusy || Boolean(store.coordinatorActiveId) || Boolean(store.coordinatorCancelNotice),
)

const coordinatorThinkingLabel = computed(() =>
  nativeMainChat.value ? (store.nativeChat.cancelRequested ? '已请求停止' : store.nativeChat.submitting ? '正在发送…' : 'Mais Bot 正在处理…') :
    formatCoordinatorThinkingLabel(store.sessions, store.coordinatorDispatchedKeys, store.coordinatorCancelNotice),
)

function agentLabel(s: HubSessionView): string {
  return s.agentPreset ? `${s.serverName} / ${s.agentPreset}` : s.serverName
}

function mentionAppearance(
  mention: string,
  sessionTarget?: { readonly serverId: string; readonly sessionId: string },
) {
  return resolveMentionAppearance(mention, sessionTarget, store.maisBotSessions, store.sessions, store.nodeAppearance)
}

const quickStarts = [
  '帮我总结任务板上的进展',
  '把这个需求拆成可执行任务',
  '查看最近一次派单结果',
]

function useQuickStart(text: string): void {
  inputText.value = text
  void nextTick(() => composer.value?.focus())
}

const submitDisabled = computed(() => {
  if (!inputText.value.trim()) return true
  if (selectedAgent.value) {
    return store.maisBotSendBusy || !selectedAgent.value.online || !selectedAgent.value.canSend
  }
  return nativeMainChat.value ? !store.nativeChat.canSubmit : !legacyMainChat.value || store.coordinatorBusy || store.maisBotModelSaving
})

function copyUserMessage(id: string, text: string): void {
  if (!text) return
  void navigator.clipboard?.writeText(text).then(() => {
    copiedUserId.value = id
    if (copyUserResetTimer !== undefined) clearTimeout(copyUserResetTimer)
    copyUserResetTimer = setTimeout(() => {
      if (copiedUserId.value === id) copiedUserId.value = ''
    }, 1500)
  }).catch(() => undefined)
}

function startEditUserMessage(id: string, text: string): void {
  editingUserId.value = id
  editingUserDraft.value = text
  void nextTick(() => {
    const input = threadEl.value?.querySelector<HTMLTextAreaElement>('[data-user-edit-input]')
    input?.focus()
    if (input) {
      const len = input.value.length
      input.setSelectionRange(len, len)
    }
  })
}

function cancelEditUserMessage(): void {
  editingUserId.value = null
  editingUserDraft.value = ''
}

function submitEditUserMessage(): void {
  const val = editingUserDraft.value.trim()
  if (!val) return
  const mainDisabled = nativeMainChat.value ? !store.nativeChat.canSubmit : !legacyMainChat.value || store.coordinatorBusy || store.maisBotModelSaving
  if (mainDisabled) return
  cancelEditUserMessage()
  if (nativeMainChat.value) void store.sendNativeMainMessage(val)
  else void store.sendCoordinatorDispatch(val)
}

function submitDispatch(): void {
  const val = inputText.value.trim()
  if (!val) return
  if (selectedAgent.value) {
    const target = selectedAgent.value
    if (store.maisBotSendBusy || !target.online || !target.canSend) return
    inputText.value = ''
    mentionMenuOpen.value = false
    mentionOpenedByButton.value = false
    void store.sendMaisBotSessionMessage(target, val, target.displayName)
    return
  }
  if (submitDisabled.value) return
  if (nativeMainChat.value) {
    inputText.value = ''
    taskReference.value = undefined
    void store.sendNativeMainMessage(val, 'queue')
    void nextTick(scrollThreadToBottom)
    return
  }
  const taskId = taskReference.value?.taskId
  inputText.value = ''
  taskReference.value = undefined
  void store.sendCoordinatorDispatch(taskId ? `任务板任务 ID：${taskId}\n${val}` : val)
}

let threadResizeObserver: ResizeObserver | undefined
let threadPinnedToBottom = true

function scrollThreadToBottom(): void {
  if (pagingMainHistory || !threadEl.value) return
  threadEl.value.scrollTop = threadEl.value.scrollHeight
  threadPinnedToBottom = true
}

function onThreadScroll(): void {
  const pane = threadEl.value
  if (!pane) return
  threadPinnedToBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 24
}

watch(threadEl, (pane) => {
  threadResizeObserver?.disconnect()
  threadResizeObserver = undefined
  if (!pane || typeof ResizeObserver === 'undefined') return
  threadResizeObserver = new ResizeObserver(() => {
    if (threadPinnedToBottom && !pagingMainHistory && threadEl.value === pane) {
      pane.scrollTop = pane.scrollHeight
    }
  })
  threadResizeObserver.observe(pane)
}, { immediate: true })

async function loadMainHistory(): Promise<void> {
  const pane = threadEl.value
  if (!pane || pagingMainHistory) return
  const previous = pane.scrollHeight - pane.scrollTop
  pagingMainHistory = true
  try {
    if (await store.nativeChat.loadOlder()) {
      await nextTick()
      if (threadEl.value === pane) pane.scrollTop = pane.scrollHeight - previous
    }
  } finally { pagingMainHistory = false }
}

watch(() => [
  store.mainChatMessages.length,
  store.mainChatMessages.at(-1)?.text,
  store.nativeChat.queue.length,
  store.nativeChat.pendingQuestion?.id,
  store.nativeChat.pendingApproval?.id,
  coordinatorThinkingActive.value,
  Boolean(store.nativeChat.goal),
], () => {
  scrollThreadToBottom()
}, { flush: 'post' })

defineExpose({
  anchorEl,
  focusComposer: () => composer.value?.focus(),
})
</script>

<template>
  <aside
    id="coordinator-panel"
    ref="sidebarEl"
    :role="mobileOpen && !expanded ? 'dialog' : undefined"
    :aria-modal="(mobileOpen && !expanded) || undefined"
    aria-label="Mais Bot 对话区"
    class="min-h-0 min-w-0 flex-col"
    :class="expanded
      ? 'flex flex-1 dot-canvas'
      : ['coordinator-sidebar card-surface shrink-0 border-studio-border md:z-10 md:h-auto md:max-h-none md:rounded-none md:border-0 md:border-r md:shadow-none',
        desktopOpen ? 'md:flex' : 'md:hidden',
        mobileOpen ? 'mobile-safe-bottom absolute inset-x-0 bottom-0 z-40 flex h-[min(84dvh,42rem)] rounded-t-[20px] border-t shadow-2xl' : 'hidden']"
    :style="!expanded ? coordinatorSidebarStyle : undefined"
  >
    <div
      v-if="!expanded && desktopOpen"
      role="separator"
      aria-orientation="vertical"
      aria-label="拖动调整工作台左侧栏宽度"
      title="拖动调整宽度（最大半屏），双击恢复默认"
      :aria-valuemin="sidebarMinWidth"
      :aria-valuemax="maxSidebarWidth()"
      :aria-valuenow="sidebarWidth"
      tabindex="0"
      class="sidebar-resizer hidden md:block"
      :class="{ 'is-dragging': resizingSidebar }"
      @pointerdown="startSidebarResize"
      @dblclick="resetSidebarWidth"
      @keydown="onSidebarResizerKeydown"
    />
    <div v-if="mobileOpen && !expanded" class="md:hidden shrink-0 px-4 pt-2 pb-2 border-b border-studio-border/60">
      <div class="mobile-sheet-handle mb-2" aria-hidden="true" />
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-semibold text-studio-ink">Mais Bot 调度</span>
        <button
          type="button"
          aria-label="关闭 Mais Bot 调度"
          class="mobile-header-disc"
          @click="emit('close')"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
        </button>
      </div>
    </div>
    <nav v-if="expanded" aria-label="Mais Bot 视图" class="flex shrink-0 items-center gap-1 border-b border-studio-border px-3 py-1 md:px-6">
      <button v-for="item in views" :key="item.id" type="button" :aria-pressed="view === item.id"
        class="mobile-tap min-h-10 shrink-0 rounded-md px-2.5 text-xs hover:text-studio-ink md:px-3"
        :class="view === item.id ? 'font-semibold text-studio-accent bg-studio-accent-soft' : 'text-studio-muted'" @click="selectView(item.id)">
        {{ item.label }}
      </button>
      <button v-if="view !== 'chat'" type="button" aria-label="刷新当前视图"
        class="mobile-tap ml-auto grid shrink-0 place-items-center rounded-md text-studio-muted hover:text-studio-ink disabled:opacity-40"
        :disabled="view === 'tasks' ? store.coordinatorTasksLoading : view === 'runs' ? store.coordinatorRunsLoading : store.coordinatorSchedulesLoading || Boolean(store.coordinatorSchedulePending)" @click="refreshView">
        <span aria-hidden="true" class="material-symbols-outlined">refresh</span>
      </button>
    </nav>

    <div v-if="view === 'tasks'" class="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]">
      <p class="text-xs text-studio-muted">任务由 Mais Bot 管理；远程执行结束后，任务不会自动标为完成。</p>
      <p v-if="store.coordinatorTasksError" role="status" class="text-sm text-studio-muted">{{ store.coordinatorTasksError }}</p>
      <p v-else-if="store.coordinatorTasksLoading && !store.coordinatorTasks.length" role="status" class="text-sm text-studio-muted">正在读取任务…</p>
      <p v-else-if="!store.coordinatorTasks.length" class="text-sm text-studio-muted">暂无任务，可在对话中让 Mais Bot 创建。</p>
      <article v-for="task in store.coordinatorTasks" :key="task.taskId" class="space-y-2 rounded-xl border border-studio-border p-3">
        <div class="flex items-start justify-between gap-2">
          <h3 class="min-w-0 text-sm font-semibold">{{ task.title }}</h3>
          <span class="shrink-0 rounded-md bg-studio-accent-soft px-2 py-0.5 text-xs text-studio-accent">{{ taskLabels[task.status] }}</span>
        </div>
        <p v-if="task.details" class="whitespace-pre-wrap text-xs text-studio-muted">{{ task.details }}</p>
        <CoordinatorRunList :runs="task.runs" @open-session="openSession" />
        <button type="button" class="mobile-tap rounded-md px-2 text-xs text-studio-accent hover:bg-studio-accent-soft" @click="askAboutTask(task)">{{ legacyMainChat ? '与 Bot 讨论此任务' : '前往主 Bot' }}</button>
      </article>
    </div>

    <div v-else-if="view === 'schedules'" class="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]">
      <p class="text-xs text-studio-muted">让 Mais Bot 草拟计划，核对内容后再激活。取消不会中断已开始的轮次。</p>
      <p v-if="store.coordinatorSchedulesError" role="status" class="text-sm text-studio-muted">{{ store.coordinatorSchedulesError }}</p>
      <p v-else-if="store.coordinatorSchedulesLoading && !store.coordinatorSchedules.length" role="status" class="text-sm text-studio-muted">正在读取计划…</p>
      <p v-else-if="!store.coordinatorSchedules.length" class="text-sm text-studio-muted">暂无计划。</p>
      <article v-for="schedule in store.coordinatorSchedules" :key="schedule.scheduleId" class="space-y-2 rounded-xl border border-studio-border p-3">
        <div class="flex items-start justify-between gap-2">
          <p class="min-w-0 whitespace-pre-wrap text-sm">{{ schedule.prompt }}</p>
          <span class="shrink-0 rounded-md bg-studio-accent-soft px-2 py-0.5 text-xs text-studio-accent">{{ scheduleLabels[schedule.status] }}</span>
        </div>
        <p v-if="schedule.status === 'active' || schedule.status === 'paused'" class="text-xs text-studio-muted">
          计划时间：{{ new Date(schedule.nextRunAt).toLocaleString() }}<template v-if="schedule.intervalMs"> · 每 {{ schedule.intervalMs / 60000 }} 分钟</template>
        </p>
        <p v-if="schedule.lastStatus" class="text-xs text-studio-muted">本次状态：{{ scheduleOutcomes[schedule.lastStatus] }}</p>
        <details v-if="schedule.lastResult" class="text-xs text-studio-muted">
          <summary class="cursor-pointer">查看最近回复</summary>
          <p class="mt-1 whitespace-pre-wrap">{{ schedule.lastResult }}</p>
        </details>
        <div v-if="schedule.status === 'paused' || schedule.status === 'active'" class="flex justify-end gap-2">
          <button type="button" class="mobile-tap rounded-md px-2 text-xs text-studio-muted hover:text-studio-ink disabled:opacity-40"
            :disabled="Boolean(store.coordinatorSchedulePending)" @click="store.updateCoordinatorSchedule(schedule.scheduleId, 'cancel')">取消计划</button>
          <button v-if="schedule.status === 'paused'" type="button" class="mobile-tap rounded-md px-2 text-xs text-studio-accent hover:bg-studio-accent-soft disabled:opacity-40"
            :disabled="Boolean(store.coordinatorSchedulePending)" @click="store.updateCoordinatorSchedule(schedule.scheduleId, 'activate')">激活计划</button>
        </div>
      </article>
    </div>

    <div v-else-if="view === 'runs'" class="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]">
      <p v-if="store.coordinatorRunsError" role="status" class="text-sm text-studio-muted">{{ store.coordinatorRunsError }}</p>
      <p v-else-if="store.coordinatorRunsLoading && !store.coordinatorState" role="status" class="text-sm text-studio-muted">正在读取派单记录…</p>
      <p v-else-if="!store.coordinatorState?.turns.length" class="text-sm text-studio-muted">暂无派单记录。</p>
      <article v-for="turn in store.coordinatorState?.turns ?? []" :key="turn.requestId" class="space-y-2 rounded-xl border border-studio-border p-3">
        <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-xs">
          <h3 :title="turn.requestId" class="font-semibold">轮次 {{ turn.requestId.slice(0, 8) }}</h3>
          <span>{{ turnLabels[turn.status] }}</span>
          <time class="basis-full text-studio-muted" :datetime="new Date(turn.updatedAt).toISOString()">{{ new Date(turn.updatedAt).toLocaleString() }}</time>
        </div>
        <CoordinatorRunList :runs="turn.children" @open-session="openSession" />
      </article>
    </div>

    <MaisNativeChatEntry v-else-if="!mainChatAvailable" :state="store.maisNativeWeb" @retry="store.refreshMaisNativeWeb()" />

    <div v-else ref="threadEl" class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]"
      :class="expanded ? 'w-full max-w-4xl self-center' : undefined"
      @scroll="onThreadScroll">
      <button v-if="nativeMainChat && store.nativeChat.hasMore" type="button" class="mobile-tap self-center rounded-md px-3 py-1 text-xs text-studio-accent" :disabled="store.nativeChat.loadingOlder" @click="loadMainHistory">{{ store.nativeChat.loadingOlder ? '正在读取…' : '加载更早记录' }}</button>
                <p v-if="nativeMainChat && !store.nativeChat.loaded && !store.nativeChat.syncNotice" role="status" class="text-sm text-studio-muted">正在读取主 Bot 会话…</p>
      <div v-if="legacyMainChat && store.mainChatMessages.length === 0 && !store.coordinatorBusy" class="my-auto flex flex-col gap-2 py-4">
        <div class="space-y-2">
          <p class="text-[11px] font-semibold uppercase tracking-[0.16em] text-studio-muted">快速开始</p>
          <button v-for="prompt in quickStarts" :key="prompt" type="button" class="mobile-tap block w-full rounded-xl border border-studio-border bg-studio-panel/60 px-3 py-2.5 text-left text-xs text-studio-muted transition-colors hover:border-studio-accent/50 hover:text-studio-ink" @click="useQuickStart(prompt)">
            {{ prompt }}
          </button>
        </div>
      </div>
      <template v-for="msg in store.mainChatMessages" :key="msg.id">
        <div
          v-if="msg.role === 'user'"
          class="self-end flex max-w-[85%] flex-col items-end gap-1"
        >
          <div
            v-if="editingUserId === msg.id"
            class="w-full min-w-[220px] rounded-xl border border-studio-accent bg-studio-panel p-2.5 flex flex-col gap-2"
          >
            <textarea
              v-model="editingUserDraft"
              data-user-edit-input
              rows="2"
              aria-label="编辑并重发消息"
              class="w-full resize-y border-0 bg-transparent text-sm text-studio-ink focus:outline-none"
              @keydown.esc.prevent.stop="cancelEditUserMessage"
              @keydown.enter.exact.prevent="!$event.isComposing && submitEditUserMessage()"
            />
            <div class="flex justify-end gap-1.5 text-xs">
              <button type="button" class="rounded-full px-2.5 py-1 text-studio-muted hover:bg-studio-bg/60" @click="cancelEditUserMessage">取消</button>
              <button
                type="button"
                class="rounded-full bg-studio-ink px-3 py-1 font-medium text-studio-bg disabled:opacity-40"
                :disabled="!editingUserDraft.trim()"
                @click="submitEditUserMessage"
              >
                发送
              </button>
            </div>
          </div>
          <template v-else>
            <div class="w-full bg-studio-bg border border-studio-border rounded-xl px-3.5 py-2.5 text-sm text-studio-ink whitespace-pre-wrap">
              <span
                v-for="mention in msg.mentions ?? []"
                :key="mention"
                class="inline-flex items-center gap-1 px-1.5 py-0.5 mr-1.5 rounded border text-xs font-medium align-baseline"
                :class="!mentionAppearance(mention, msg.sessionTarget).botColor ? 'bg-studio-accent-soft border-studio-accent/25 text-studio-accent' : undefined"
                :style="nodeAvatarBoxStyle(mentionAppearance(mention, msg.sessionTarget).botColor)"
              >
                <BotIcon
                  :size="14"
                  :shape="mentionAppearance(mention, msg.sessionTarget).botShape"
                  :color="mentionAppearance(mention, msg.sessionTarget).botColor"
                  :class="!mentionAppearance(mention, msg.sessionTarget).botColor ? 'text-studio-accent' : undefined"
                />
                <span :style="botTextColorStyle(mentionAppearance(mention, msg.sessionTarget).botColor)">{{ mention }}</span>
              </span>
              <span>{{ msg.text }}</span>
            </div>
            <div v-if="msg.text.trim()" class="flex items-center gap-0.5 text-studio-muted">
              <button
                type="button"
                class="inline-flex size-7 items-center justify-center rounded-md hover:bg-studio-panel hover:text-studio-ink transition-colors"
                :aria-label="copiedUserId === msg.id ? '已复制' : '复制消息'"
                :title="copiedUserId === msg.id ? '已复制' : '复制'"
                @click="copyUserMessage(msg.id, msg.text)"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">
                  {{ copiedUserId === msg.id ? 'check' : 'content_copy' }}
                </span>
              </button>
              <button
                type="button"
                class="inline-flex size-7 items-center justify-center rounded-md hover:bg-studio-panel hover:text-studio-ink transition-colors"
                aria-label="编辑重发"
                title="编辑重发"
                @click="startEditUserMessage(msg.id, msg.text)"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">edit</span>
              </button>
            </div>
          </template>
        </div>
        <div
          v-else-if="msg.text.trim() || msg.badge || msg.sessionTarget || (msg.mentions?.length ?? 0) > 0"
          class="flex flex-col gap-2 text-sm text-studio-ink leading-relaxed"
        >
          <div class="flex flex-wrap items-center gap-1.5 text-xs text-studio-muted min-w-0">
            <BotIcon
              :class="!msg.thinkingAgent || !msg.sessionTarget || !store.nodeAppearance(msg.sessionTarget.serverId).botColor ? 'text-studio-accent' : undefined"
              :size="19"
              :shape="msg.thinkingAgent && msg.sessionTarget ? store.nodeAppearance(msg.sessionTarget.serverId).botShape : undefined"
              :color="msg.thinkingAgent && msg.sessionTarget ? store.nodeAppearance(msg.sessionTarget.serverId).botColor : undefined"
            />
            <span
              class="min-w-0 truncate font-semibold"
              :style="botTextColorStyle(msg.thinkingAgent && msg.sessionTarget ? store.nodeAppearance(msg.sessionTarget.serverId).botColor : undefined)"
            >{{ msg.thinkingAgent || 'Mais Bot' }}</span>
            <span v-if="!msg.thinkingAgent && msg.badge">· {{ msg.badge }}</span>
            <button
              v-if="msg.sessionTarget"
              type="button"
              class="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-studio-muted hover:text-studio-ink hover:bg-studio-panel transition-colors"
              @click="openSession(msg.sessionTarget)"
            >
              <span>查看原会话</span>
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_forward</span>
            </button>
          </div>
          <div v-if="msg.thinkingAgent && (msg.mentionState ?? 'thinking') === 'thinking'" class="py-0.5 pl-[25px]">
            <MaisBotThinkingPill :label="`${msg.thinkingAgent} 正在思考…`" />
          </div>
          <div v-else-if="msg.text.trim()" class="dsh-markdown pl-[25px]" v-html="renderSafeMarkdown(msg.text)" @click="handleMarkdownClick" />
          <div v-if="(msg.mentions?.length ?? 0) > 0" class="flex flex-wrap gap-1 pl-[25px]">
            <span
              v-for="mention in msg.mentions ?? []"
              :key="mention"
              class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-xs font-medium"
              :class="!mentionAppearance(mention, msg.sessionTarget).botColor ? 'bg-studio-accent-soft border-studio-accent/25 text-studio-accent' : undefined"
              :style="nodeAvatarBoxStyle(mentionAppearance(mention, msg.sessionTarget).botColor)"
            >
              <BotIcon
                :size="14"
                :shape="mentionAppearance(mention, msg.sessionTarget).botShape"
                :color="mentionAppearance(mention, msg.sessionTarget).botColor"
                :class="!mentionAppearance(mention, msg.sessionTarget).botColor ? 'text-studio-accent' : undefined"
              />
              <span :style="botTextColorStyle(mentionAppearance(mention, msg.sessionTarget).botColor)">{{ mention }}</span>
            </span>
          </div>
          <div
            v-if="!(msg.thinkingAgent && (msg.mentionState ?? 'thinking') === 'thinking') && msg.text.trim() && (!coordinatorThinkingActive || msg.id !== store.mainChatMessages.at(-1)?.id)"
            class="flex items-center gap-0.5 pl-[25px] text-studio-muted"
          >
            <button
              type="button"
              class="inline-flex size-7 items-center justify-center rounded-md hover:bg-studio-panel hover:text-studio-ink transition-colors"
              :aria-label="copiedUserId === msg.id ? '已复制' : '复制回复'"
              :title="copiedUserId === msg.id ? '已复制' : '复制'"
              @click="copyUserMessage(msg.id, msg.text)"
            >
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">
                {{ copiedUserId === msg.id ? 'check' : 'content_copy' }}
              </span>
            </button>
          </div>
        </div>
      </template>

      <MaisInteractionCards
        v-if="nativeMainChat && (store.nativeChat.pendingApproval || store.nativeChat.pendingQuestion)"
        bot-name="Mais Bot"
        :pending-approval="store.nativeChat.pendingApproval"
        :pending-question="store.nativeChat.pendingQuestion"
        :busy="store.nativeChat.responding"
        allow-cancel-question
        @respond-approval="store.nativeChat.respondApproval"
        @respond-question="store.nativeChat.respondQuestion"
        @cancel-question="store.nativeChat.respondQuestion({ cancelled: true })"
      />

      <div v-if="coordinatorThinkingActive" class="flex items-center justify-between gap-2 pt-1">
        <MaisBotThinkingPill :label="coordinatorThinkingLabel" />
        <button
          v-if="nativeMainChat ? store.nativeChat.running : store.coordinatorActiveId"
          type="button"
          aria-label="停止响应"
          title="停止响应"
          class="mobile-tap inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-studio-border bg-studio-panel text-studio-ink transition-colors hover:border-studio-accent/60 hover:text-studio-accent disabled:opacity-40"
          :disabled="nativeMainChat ? store.nativeChat.cancelling || store.nativeChat.cancelRequested : Boolean(store.coordinatorCancelNotice)"
          @click="nativeMainChat ? store.nativeChat.cancel() : store.cancelCoordinatorTurn()"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">stop</span>
        </button>
      </div>

      <!-- Running Agent Status Cards (shown after composer dispatch while agent is running) -->
      <div v-if="runningWorkCards.length > 0" ref="anchorEl" class="flex flex-col gap-2">
        <button
          v-for="s in runningWorkCards"
          :key="s.key"
          type="button"
          class="thinking-glass rounded-xl p-3 flex flex-col gap-1 text-left w-full"
          @click="openSession(s)"
        >
          <div class="relative z-10 flex items-center gap-2">
            <span class="w-2 h-2 rounded-full bg-studio-accent animate-pulse shrink-0" />
            <span class="text-xs font-semibold text-studio-ink truncate">Agent 正在工作</span>
          </div>
          <div class="relative z-10 text-xs text-studio-muted truncate pl-4">
            {{ agentLabel(s) }} · {{ s.title || `Session ${s.sessionId.slice(0, 8)}` }}
          </div>
        </button>
      </div>
    </div>

    <form
      v-if="view === 'chat'"
      data-mais-bot-mention
      class="mobile-safe-bottom relative shrink-0 border-t border-studio-border bg-transparent p-3"
      :class="expanded ? 'w-full max-w-4xl self-center' : undefined"
      @submit.prevent="submitDispatch"
    >
      <div
        v-if="mentionMenuOpen"
        role="listbox"
        aria-label="选择已加入 Mais Bot 的 Agent"
        class="studio-dropdown-panel absolute bottom-full left-3 right-3 z-30 mb-2 overflow-hidden"
      >
        <div class="flex items-center justify-between gap-2 border-b border-studio-border/80 px-3 py-2 text-[11px] text-studio-muted">
          <span class="font-medium text-studio-ink">选择已加入 Mais Bot 的 Agent</span>
          <button
            type="button"
            class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-studio-muted hover:text-studio-ink disabled:opacity-40"
            :disabled="store.maisBotSessionsLoading"
            @click="store.refreshMaisBotSessions()"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
            <span>刷新</span>
          </button>
        </div>
        <div v-if="store.maisBotSessionsLoading && selectableMentionAgents.length === 0" class="px-3 py-3 text-xs text-studio-muted">
          正在读取已加入的 Agent…
        </div>
        <div v-else-if="selectableMentionAgents.length === 0" class="px-3 py-3 text-xs leading-relaxed text-studio-muted">
          暂无已加入 Mais Bot 的 Agent，请在工作台会话卡片中点击「加入到 Mais Bot」。
        </div>
        <div v-else-if="filteredJoinedAgents.length === 0" class="px-3 py-3 text-xs text-studio-muted">
          没有匹配的 Agent
        </div>
        <div v-else class="max-h-60 overflow-y-auto p-1">
          <button
            v-for="(agent, idx) in filteredJoinedAgents"
            :key="agent.key"
            type="button"
            role="option"
            :aria-selected="idx === highlightedMentionIndex"
            class="flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors"
            :class="idx === highlightedMentionIndex ? 'bg-studio-accent-soft text-studio-ink' : 'hover:bg-studio-bg/60 text-studio-ink'"
            @mouseenter="highlightedMentionIndex = idx"
            @click="selectMentionAgent(agent)"
          >
            <div class="flex min-w-0 items-center gap-2.5">
              <div
                class="grid size-7 shrink-0 place-items-center rounded-lg border"
                :class="!store.nodeAppearance(agent.serverId).botColor ? 'bg-studio-accent-soft text-studio-accent border-studio-accent/20' : undefined"
                :style="nodeAvatarBoxStyle(store.nodeAppearance(agent.serverId).botColor)"
              >
                <BotIcon
                  :size="16"
                  :status="agent.statusCategory"
                  :shape="store.nodeAppearance(agent.serverId).botShape"
                  :color="store.nodeAppearance(agent.serverId).botColor"
                />
              </div>
              <div class="min-w-0">
                <div class="truncate text-xs font-semibold text-studio-ink">
                  @{{ agent.displayName }}
                </div>
                <div class="truncate text-[11px] text-studio-muted">
                  {{ agent.serverName }}<template v-if="agent.updatedAt"> · {{ formatRelativeTime(agent.updatedAt) }}</template>
                </div>
              </div>
            </div>
            <span
              class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium"
              :class="!agent.online
                ? 'bg-rose-500/15 text-rose-300'
                : (agent.canSend ? 'bg-studio-accent-soft text-studio-accent' : 'bg-amber-500/15 text-amber-300')"
            >
              {{ !agent.online ? '离线' : (agent.canSend ? '已加入 · 可发送' : '已加入 · 只读') }}
            </span>
          </button>
        </div>
      </div>

      <div v-if="selectedAgent" class="mb-2 rounded-xl border border-studio-accent/30 bg-studio-accent-soft/45 px-2.5 py-2 text-xs">
        <div class="flex items-center justify-between gap-2">
          <div class="flex min-w-0 items-center gap-2">
            <BotIcon
              :size="16"
              :class="!store.nodeAppearance(selectedAgent.serverId).botColor ? 'text-studio-accent' : undefined"
              :status="selectedAgent.statusCategory"
              :shape="store.nodeAppearance(selectedAgent.serverId).botShape"
              :color="store.nodeAppearance(selectedAgent.serverId).botColor"
            />
            <span
              class="truncate font-semibold"
              :style="botTextColorStyle(store.nodeAppearance(selectedAgent.serverId).botColor)"
            >@{{ selectedAgent.displayName }}</span>
            <span class="truncate text-[11px] text-studio-muted">· {{ selectedAgent.serverName }}</span>
          </div>
          <button
            type="button"
            aria-label="取消 @ 该 Agent"
            class="mobile-tap shrink-0 px-1.5 text-studio-muted hover:text-studio-ink"
            @click="clearSelectedAgent"
          >
            移除
          </button>
        </div>
        <p v-if="!selectedAgent.online" class="mt-1.5 text-[11px] text-rose-400">
          该 Agent 所在节点当前离线，暂无法发送消息。
        </p>
        <p v-else-if="!selectedAgent.canSend" class="mt-1.5 text-[11px] text-amber-300">当前会话无法发送消息。</p>
        <p v-if="mentionError" role="alert" class="mt-1 text-[11px] text-rose-400">{{ mentionError }}</p>
      </div>

      <p v-if="legacyMainChat && !selectedAgent && store.currentUser && (modelSelectError || store.maisBotModelError)" role="status" class="mb-1.5 text-xs text-amber-300">
        {{ modelSelectError || store.maisBotModelError }}
      </p>

      <div v-if="legacyMainChat && taskReference && !selectedAgent" class="mb-1.5 flex items-center justify-between gap-2 text-xs text-studio-muted">
        <span class="truncate">关联任务：{{ taskReference.title }}</span>
        <button type="button" class="mobile-tap shrink-0 px-2 text-studio-accent" @click="taskReference = undefined">移除</button>
      </div>
      <p v-if="nativeMainChat && !selectedAgent && (store.nativeChat.syncNotice || store.nativeChat.actionNotice)" role="status" class="mb-1.5 text-xs text-amber-300">
        {{ store.nativeChat.actionNotice || store.nativeChat.syncNotice }}
        <button v-if="store.nativeChat.syncNotice" type="button" class="mobile-tap px-2 text-studio-accent" @click="store.nativeChat.retryConnection()">重新连接</button>
      </p>
      <MaisGoalBar
        v-if="nativeMainChat && !selectedAgent && store.nativeChat.goal"
        :goal="store.nativeChat.goal"
        :busy="store.nativeChat.updatingGoal"
        :inset="false"
        @edit="objective => void store.nativeChat.updateGoal({ kind: 'edit', objective })"
        @pause="void store.nativeChat.updateGoal({ kind: 'pause' })"
        @resume="void store.nativeChat.updateGoal({ kind: 'resume' })"
        @clear="void store.nativeChat.updateGoal({ kind: 'clear' })"
      />
      <div class="coord-composer-stack">
        <MaisQueueDock
          v-if="nativeMainChat && !selectedAgent && store.nativeChat.queue.length > 0"
          :items="store.nativeChat.queue"
          :busy-item-id="store.nativeChat.updatingQueueId"
          :running="store.nativeChat.running"
          attached
          @edit="(itemId, text) => store.nativeChat.updateQueueItem(itemId, { kind: 'edit', text })"
          @steer="itemId => store.nativeChat.updateQueueItem(itemId, { kind: 'steer' })"
          @remove="itemId => store.nativeChat.updateQueueItem(itemId, { kind: 'remove' })"
        />

        <button v-if="!mainChatAvailable && !selectedAgent" type="button"
          class="mobile-tap rounded-lg px-2 py-1.5 text-xs font-semibold text-studio-accent hover:bg-studio-accent-soft"
          :aria-expanded="mentionMenuOpen" @click="toggleMentionMenu" @keydown="handleComposerKeydown">@ 选择 Agent</button>
        <div v-else class="coord-composer-box rounded-xl border border-studio-border aurora-surface p-2.5 flex items-center gap-2 focus-within:border-studio-accent transition-colors">
          <button
            type="button"
            aria-label="@ 已加入 Mais Bot 的 Agent"
            title="@ 已加入 Mais Bot 的 Agent"
            :aria-expanded="mentionMenuOpen"
            class="mobile-tap size-7 rounded-lg inline-flex items-center justify-center text-sm font-semibold transition-colors shrink-0"
            :class="mentionMenuOpen || selectedAgent ? 'bg-studio-accent-soft text-studio-accent' : 'text-studio-muted hover:text-studio-ink hover:bg-studio-panel/80'"
            @click="toggleMentionMenu"
          >
            @
          </button>
          <input
            ref="composer"
            v-model="inputText"
            type="text"
            :placeholder="selectedAgent
              ? (selectedAgent.canSend ? `向 @${selectedAgent.displayName} 发送消息…` : `@${selectedAgent.displayName} 当前仅只读…`)
              : (store.coordinatorBusy ? 'Mais Bot 正在处理…' : '向 Mais Bot 发送消息…')"
            :aria-label="selectedAgent ? `向 @${selectedAgent.displayName} 发送消息` : '向 Mais Bot 发送消息'"
            class="min-w-0 flex-1 border-0 bg-transparent text-base md:text-sm text-studio-ink placeholder:text-studio-muted focus:ring-0 focus:outline-none p-0"
            @input="syncMentionFromInput"
            @keyup="syncMentionFromInput"
            @compositionend="syncMentionFromInput"
            @click="syncMentionFromInput"
            @keydown="handleComposerKeydown"
          />
          <StudioSelect
            v-if="legacyMainChat && !selectedAgent && store.currentUser"
            aria-label="Mais Bot 模型选择"
            variant="icon"
            icon="auto_awesome"
            placement="top"
            align="right"
            menu-min-width-class="min-w-[17rem] max-w-[20rem]"
            :title="modelButtonTitle"
            :model-value="modelSelector.selected"
            :options="modelSelector.options"
            :options-disabled="modelSelectorDisabled"
            :active-indicator="Boolean(modelSelector.selected)"
            @update:model-value="changeMaisBotModel"
          >
            <template #slider="{ openModels, selectedLabel }">
              <ReasoningEffortSlider
                :model-value="modelReasoningEffort"
                :model-label="selectedLabel"
                interactive-model
                :disabled="modelSelectorDisabled"
                @open-models="openModels"
                @update:model-value="changeMaisBotReasoningEffort"
              />
            </template>
            <template #menu-actions>
              <button
                v-if="!store.maisBotModelLoading && !store.maisBotModelSaving"
                type="button"
                aria-label="刷新 Mais Bot 模型"
                title="刷新 Mais Bot 模型"
                class="mobile-tap inline-flex size-6 shrink-0 items-center justify-center rounded-md text-studio-muted hover:bg-studio-bg/60 hover:text-studio-ink"
                @mousedown.prevent
                @click.stop="store.refreshMaisBotModelConfig()"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">refresh</span>
              </button>
            </template>
            <template #menu-header>
              <p v-if="modelSelectorStatus" role="status" class="px-2 pb-1 text-[11px] text-studio-muted">
                {{ modelSelectorStatus }}
              </p>
            </template>
          </StudioSelect>
          <button
            type="submit"
            :aria-label="selectedAgent ? `发送给 @${selectedAgent.displayName}` : '发送给 Mais Bot'"
            :disabled="submitDisabled"
            class="mobile-tap size-7 rounded-lg bg-studio-ink text-studio-bg flex items-center justify-center hover:opacity-90 disabled:opacity-40 shrink-0"
          >
            <span class="material-symbols-outlined">arrow_upward</span>
          </button>
        </div>
      </div>
    </form>
  </aside>
</template>

<style scoped>
.coord-composer-stack {
  --qdock-border-width: 1px;
  --qdock-border-color: var(--color-studio-border);
}

.coord-composer-stack:has(.coord-composer-box:focus-within) {
  --qdock-border-color: var(--color-studio-accent);
}

@media (min-width: 768px) {
  .coordinator-sidebar {
    position: relative;
    width: clamp(240px, var(--coord-side-width, 340px), 50%);
    min-width: 240px;
    max-width: 50%;
  }
}
</style>
