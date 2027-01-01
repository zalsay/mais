<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import type { HubSessionView, SessionStatusCategory, ToolCallEntry } from '../types.js'
import { handleMarkdownClick, renderSafeMarkdown } from '../utils/markdown.js'
import { loadDraftCache, saveDraftCache } from '../utils/draftCache.js'
import type { MarkdownImageContext } from '../utils/mediaUrl.js'
import { nodeAvatarBoxStyle, serverThemeStyle } from '../utils/botCatalog.js'
import BotIcon from './BotIcon.vue'
import ChatImageGallery from './ChatImageGallery.vue'
import DshComposer, { type ComposerMenuItem, type PendingAttachmentPayload } from './DshComposer.vue'
import ImageLightbox from './ImageLightbox.vue'
import MaisGoalBar from './MaisGoalBar.vue'
import MaisInteractionCards from './MaisInteractionCards.vue'
import StatusDot from './StatusDot.vue'
import MessageTtsButton from './MessageTtsButton.vue'

const store = useHubStore()
const session = computed<HubSessionView>(() => store.activeSession!)
const sessionBotColor = computed(() => store.nodeAppearance(session.value.serverId).botColor)
const sessionThemeStyle = computed(() => serverThemeStyle(sessionBotColor.value))
const previewImage = ref<{ src: string; alt: string } | null>(null)
const sessionMarkdownImageCtx = computed<MarkdownImageContext>(() => ({
  kind: 'node',
  baseUrl: store.hubBaseUrl,
  token: store.webToken,
  serverId: session.value.serverId,
  sessionId: session.value.sessionId,
  cwd: session.value.cwd,
}))
function onSessionMarkdownClick(event: MouseEvent): void {
  handleMarkdownClick(event, (src, alt) => {
    previewImage.value = { src, alt }
  })
}

const scrollContainerEl = ref<HTMLElement | null>(null)
const switcherButton = ref<HTMLButtonElement | null>(null)
const closeSwitcherButton = ref<HTMLButtonElement | null>(null)
const mobileActionSheetOpen = ref(false)
function sessionDraftScope(key?: string): string {
  return `session:${store.currentUser?.username ?? 'anon'}:${key || session.value?.key || ''}`
}

const promptText = ref(loadDraftCache(sessionDraftScope()))
const sendMode = ref<'queue' | 'steer'>('queue')
const editingTitle = ref(false)
const titleDraft = ref('')

// Track collapsed state for reasoning & tool call panels
const expandedReasoning = ref<Record<string, boolean>>({})
const expandedTools = ref<Record<string, boolean>>({})

// Queue edit state
const editingQueueId = ref<string | null>(null)
const editingQueueText = ref('')
const savingQueueEdit = ref(false)
let queueEditEl: HTMLTextAreaElement | null = null
function setQueueEditEl(el: unknown): void {
  queueEditEl = el instanceof HTMLTextAreaElement ? el : null
}

// Message copy & inline user-edit state
const copiedMessageKey = ref('')
const editingUserMessageId = ref<string | null>(null)
const editingUserText = ref('')
let copyResetTimer: ReturnType<typeof setTimeout> | undefined

function copyMessageText(key: string, text: string): void {
  if (!text) return
  void navigator.clipboard?.writeText(text).then(() => {
    copiedMessageKey.value = key
    if (copyResetTimer !== undefined) clearTimeout(copyResetTimer)
    copyResetTimer = setTimeout(() => {
      if (copiedMessageKey.value === key) copiedMessageKey.value = ''
    }, 1500)
  }).catch(() => undefined)
}

function startEditUserMessage(id: string, text: string): void {
  editingUserMessageId.value = id
  editingUserText.value = text
  void nextTick(() => {
    const input = scrollContainerEl.value?.querySelector<HTMLTextAreaElement>('[data-user-edit-input]')
    input?.focus()
    if (input) {
      const len = input.value.length
      input.setSelectionRange(len, len)
    }
  })
}

function cancelEditUserMessage(): void {
  editingUserMessageId.value = null
  editingUserText.value = ''
}

async function submitEditUserMessage(): Promise<void> {
  const text = editingUserText.value.trim()
  if (!text) return
  const mode = sendMode.value
  cancelEditUserMessage()
  try {
    await store.sendPrompt(text, mode)
  } catch {
    // Error notice is appended to the session timeline by store.sendPrompt
  }
}

function handleEditUserKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    cancelEditUserMessage()
    return
  }
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
  if (!event.shiftKey) {
    event.preventDefault()
    void submitEditUserMessage()
  }
}

// Mais Bot membership state for active session
const membershipPending = ref(false)
const membershipNotice = ref<{ text: string; error?: boolean } | undefined>()
let membershipRequest: AbortController | undefined

const isCurrentSessionJoined = computed(() =>
  store.maisBotSessions.some(
    item => item.serverId === session.value.serverId && item.sessionId === session.value.sessionId,
  ),
)

async function toggleActiveSessionMaisBot(): Promise<void> {
  if (membershipPending.value || !store.currentUser) return
  const cur = session.value
  const joined = !isCurrentSessionJoined.value
  membershipRequest?.abort()
  const request = membershipRequest = new AbortController()
  membershipPending.value = true
  membershipNotice.value = undefined
  try {
    await store.setMaisBotSessionMembership(
      { serverId: cur.serverId, sessionId: cur.sessionId },
      joined,
      request.signal,
    )
    if (!request.signal.aborted) {
      membershipNotice.value = { text: joined ? '已加入到 Mais Bot' : '已从 Mais Bot 移除' }
    }
  } catch (error) {
    if (!request.signal.aborted) {
      membershipNotice.value = {
        text: error instanceof Error ? error.message : '未能更新 Mais Bot 会话',
        error: true,
      }
    }
  } finally {
    if (membershipRequest === request) {
      membershipRequest = undefined
      membershipPending.value = false
    }
  }
}

watch(
  () => session.value?.key,
  (nextKey, prevKey) => {
    if (prevKey && prevKey !== nextKey) saveDraftCache(sessionDraftScope(prevKey), promptText.value)
    if (nextKey !== prevKey) promptText.value = nextKey ? loadDraftCache(sessionDraftScope(nextKey)) : ''
    membershipRequest?.abort()
    membershipRequest = undefined
    membershipPending.value = false
    membershipNotice.value = undefined
    cancelEditUserMessage()
    if (copyResetTimer !== undefined) {
      clearTimeout(copyResetTimer)
      copyResetTimer = undefined
    }
    copiedMessageKey.value = ''
  },
)

watch(promptText, (text) => {
  const key = session.value?.key
  if (key) saveDraftCache(sessionDraftScope(key), text)
})

onBeforeUnmount(() => {
  membershipRequest?.abort()
  if (copyResetTimer !== undefined) clearTimeout(copyResetTimer)
})

// Server grouping & expand/collapse state in #session-switcher
const expandedSwitcherServers = ref<Set<string>>(new Set())

interface SwitcherServerGroup {
  readonly serverId: string
  readonly serverName: string
  readonly botShape?: string
  readonly botColor?: string
  readonly online: boolean
  readonly sessions: HubSessionView[]
  readonly runningCount: number
}

const switcherServerGroups = computed<SwitcherServerGroup[]>(() => {
  const byServer = new Map<string, HubSessionView[]>()
  for (const item of store.workspaceSessions) {
    const list = byServer.get(item.serverId)
    if (list) list.push(item)
    else byServer.set(item.serverId, [item])
  }
  const nodeMap = new Map(store.nodes.map(n => [n.serverId, n]))
  const orderedIds: string[] = []
  for (const node of store.nodes) {
    if (byServer.has(node.serverId)) orderedIds.push(node.serverId)
  }
  for (const sid of byServer.keys()) {
    if (!orderedIds.includes(sid)) orderedIds.push(sid)
  }
  return orderedIds.map((serverId) => {
    const sessions = byServer.get(serverId) ?? []
    const node = nodeMap.get(serverId)
    const appearance = store.nodeAppearance(serverId)
    return {
      serverId,
      serverName: node?.displayName || sessions[0]?.serverName || serverId,
      botShape: appearance.botShape,
      botColor: appearance.botColor,
      online: node ? node.status === 'online' : true,
      sessions,
      runningCount: sessions.filter(s => s.statusCategory === 'running').length,
    }
  })
})

const allSwitcherCollapsed = computed(() =>
  switcherServerGroups.value.length > 0
  && switcherServerGroups.value.every(g => !expandedSwitcherServers.value.has(g.serverId)),
)

function isSwitcherServerExpanded(serverId: string): boolean {
  return expandedSwitcherServers.value.has(serverId)
}

function toggleSwitcherServer(serverId: string): void {
  const next = new Set(expandedSwitcherServers.value)
  if (next.has(serverId)) next.delete(serverId)
  else next.add(serverId)
  expandedSwitcherServers.value = next
}

function toggleAllSwitcherServers(): void {
  if (allSwitcherCollapsed.value) {
    expandedSwitcherServers.value = new Set(switcherServerGroups.value.map(g => g.serverId))
  } else {
    expandedSwitcherServers.value = new Set()
  }
}

watch(
  () => session.value?.messages.length,
  () => {
    void nextTick(() => {
      if (scrollContainerEl.value) {
        scrollContainerEl.value.scrollTop = scrollContainerEl.value.scrollHeight
      }
    })
  },
)

watch(() => store.isDrawerOpen, (open) => {
  if (open && session.value?.serverId && !expandedSwitcherServers.value.has(session.value.serverId)) {
    const next = new Set(expandedSwitcherServers.value)
    next.add(session.value.serverId)
    expandedSwitcherServers.value = next
  }
  void nextTick(() => (open ? closeSwitcherButton.value : switcherButton.value)?.focus())
})

function badgeClass(status: SessionStatusCategory): string {
  switch (status) {
    case 'running': return 'bg-studio-accent-soft text-studio-accent border border-studio-accent/30'
    case 'pending': return 'bg-amber-500/15 text-amber-300 border border-amber-500/25'
    case 'error': return 'bg-rose-500/15 text-rose-300 border border-rose-500/25'
    default: return 'bg-studio-panel/70 text-studio-muted border border-studio-border'
  }
}

function statusText(status: SessionStatusCategory): string {
  switch (status) {
    case 'running': return '运行中'
    case 'pending': return '待确认'
    case 'error': return '需处理'
    default: return '空闲'
  }
}

const runningDetail = computed(() => {
  const text = session.value?.summaryText?.trim() ?? ''
  if (
    !text
    || text === '运行中…'
    || text.startsWith('工作目录：')
    || /^Session [a-zA-Z0-9_-]{6,12}$/.test(text)
  ) {
    return ''
  }
  return text
})

const toolStatusLabels: Record<ToolCallEntry['status'], string> = {
  running: '执行中', completed: '已完成', failed: '失败', unconfirmed: '结果未确认',
}

const activeTailAssistantId = computed<string | undefined>(() => {
  if (!session.value?.running) return undefined
  const msgs = session.value.messages
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i]!
    if (msg.role === 'system-notice') continue
    return msg.role === 'assistant' && !msg.turnEnded ? msg.id : undefined
  }
  return undefined
})

function toolStatus(call: ToolCallEntry, messageId?: string): ToolCallEntry['status'] {
  const canBeRunning = Boolean(
    session.value.running
    && (!messageId || activeTailAssistantId.value === messageId),
  )
  return call.status === 'running' && !canBeRunning ? 'unconfirmed' : call.status
}

const quickPrompts = computed(() => {
  if (session.value.statusCategory === 'running') {
    return ['查看当前变更详情', '输出阶段性总结', '/compact']
  }
  if (session.value.statusCategory === 'pending') {
    return ['先说明修改影响范围', '延后执行该操作']
  }
  return ['展开执行细节', '运行项目测试', '总结本次变更']
})

const composerMenuItems = computed<ComposerMenuItem[]>(() => {
  const promptItems: ComposerMenuItem[] = quickPrompts.value.map((p, idx) => ({
    id: `prompt-${idx}`,
    title: p,
    insertText: p,
    kind: p.startsWith('/') ? 'command' : 'prompt',
  }))
  const commands: ComposerMenuItem[] = [
    { id: 'cmd-compact', title: '/compact', description: '压缩会话上下文以释放空间', insertText: '/compact ', kind: 'command' },
    { id: 'cmd-plan', title: '/plan', description: '进入规划模式并生成执行计划', insertText: '/plan ', kind: 'command' },
    { id: 'cmd-goal', title: '/goal', description: '设定持续执行的目标任务', insertText: '/goal ', kind: 'command' },
    { id: 'cmd-status', title: '/status', description: '查看当前会话与服务状态', insertText: '/status', kind: 'command' },
    { id: 'cmd-clear', title: '/clear', description: '开启新一轮清空上下文', insertText: '/clear', kind: 'command' },
  ]
  const seen = new Set(commands.map(c => c.title))
  return [...commands, ...promptItems.filter(p => !seen.has(p.title))]
})

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

async function handleSubmitPrompt(
  overrideMode?: 'queue' | 'steer',
  attachments: PendingAttachmentPayload[] = [],
): Promise<void> {
  const val = promptText.value.trim()
  if (!val && attachments.length === 0) return
  const mode = overrideMode ?? sendMode.value
  promptText.value = ''
  try {
    await store.sendPrompt(val, mode, attachments)
  } catch {
    // Error notice is appended to the session timeline by store.sendPrompt
  }
}

function startRename(): void {
  titleDraft.value = session.value.title || ''
  editingTitle.value = true
}

async function commitRename(): Promise<void> {
  editingTitle.value = false
  if (titleDraft.value.trim()) {
    await store.renameActiveSession(titleDraft.value)
  }
}

function selectModelFromComposer(provider: string, model: string, reasoningEffort?: import('@dsh-hub/protocol').ReasoningEffort | string): void {
  void store.selectModel(provider, model, undefined, reasoningEffort)
}

function selectPresetFromComposer(presetId: string): void {
  void store.selectPreset(presetId)
}

function resizeQueueEditor(): void {
  const el = queueEditEl
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`
}

function startEditQueue(id: string, text: string): void {
  if (savingQueueEdit.value) return
  editingQueueId.value = id
  editingQueueText.value = text
  void nextTick(() => {
    resizeQueueEditor()
    const el = queueEditEl
    if (el) {
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    }
  })
}

function cancelEditQueue(): void {
  if (savingQueueEdit.value) return
  editingQueueId.value = null
  editingQueueText.value = ''
}

async function saveEditQueue(id: string): Promise<void> {
  const text = editingQueueText.value.trim()
  if (!text || savingQueueEdit.value || editingQueueId.value !== id) return
  savingQueueEdit.value = true
  try {
    await store.updateQueueItem(id, { kind: 'edit', text })
    editingQueueId.value = null
    editingQueueText.value = ''
  } catch {
    // Keep the draft in the editor so the user can retry.
  } finally {
    savingQueueEdit.value = false
  }
}

watch(() => session.value?.queue.map(item => item.id), (ids) => {
  if (editingQueueId.value && !ids?.includes(editingQueueId.value)) {
    editingQueueId.value = null
    editingQueueText.value = ''
  }
})
</script>

<template>
  <section class="relative flex-1 flex flex-col min-h-0 overflow-hidden" :style="sessionThemeStyle">
    <!-- Mobile Unified Top Bar (cc-sandbox 01-chat/composer.jpg) -->
    <header :inert="store.isDrawerOpen" class="mobile-topbar border-b border-studio-border/40 bg-studio-bg/90 md:hidden">
      <div class="mobile-topbar__side">
        <button
          type="button"
          aria-label="返回卡片"
          title="返回卡片"
          class="mobile-header-disc"
          @click="store.closeActiveSession()"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">chevron_left</span>
        </button>
      </div>

      <button
        v-if="!editingTitle"
        type="button"
        class="mobile-topbar__center"
        @click="mobileActionSheetOpen = true"
      >
        <span class="mobile-topbar__title">{{ session.title || `Session ${session.sessionId.slice(0, 8)}` }}</span>
        <span
          class="mobile-topbar__sub mt-0.5"
          :class="session.statusCategory === 'running' ? 'inline-flex items-center justify-center gap-1' : undefined"
        >
          <span
            v-if="session.statusCategory === 'running'"
            class="session-running-dots session-running-dots--sm text-studio-accent"
            aria-hidden="true"
          >
            <span class="session-running-dot" />
            <span class="session-running-dot" />
            <span class="session-running-dot" />
          </span>
          <span class="truncate">
            <template v-if="session.statusCategory === 'running'">
              {{ statusText(session.statusCategory) }}<template v-if="runningDetail"> · {{ runningDetail }}</template>
            </template>
            <template v-else>{{ session.serverName }} · {{ statusText(session.statusCategory) }}</template>
          </span>
        </span>
      </button>
      <div v-else class="mobile-topbar__center px-1">
        <input
          v-model="titleDraft"
          type="text"
          class="w-full rounded-lg border border-studio-accent aurora-surface px-2.5 py-1 text-center text-base font-semibold text-studio-ink focus:outline-none"
          @keyup.enter="commitRename"
          @blur="commitRename"
        />
      </div>

      <div class="mobile-topbar__side mobile-topbar__side--right">
        <div class="mobile-header-capsule">
          <button
            type="button"
            class="mobile-header-disc"
            aria-label="切换会话"
            aria-controls="session-switcher"
            :aria-expanded="store.isDrawerOpen"
            @click="store.isDrawerOpen = true"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">dock_to_right</span>
          </button>
          <button
            type="button"
            class="mobile-header-disc"
            aria-label="更多会话操作"
            @click="mobileActionSheetOpen = true"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">more_horiz</span>
          </button>
        </div>
      </div>
    </header>

    <!-- Desktop Session context and actions -->
    <Teleport defer to="#top-header-bot-slot">
      <div
        :inert="store.isDrawerOpen"
        :style="sessionThemeStyle"
        class="hidden md:flex min-w-0 flex-1 items-center justify-between gap-2 lg:gap-3"
      >
        <div class="flex min-w-0 flex-1 items-center gap-2 md:gap-2.5">
          <div class="hidden h-5 w-px shrink-0 bg-studio-border md:block" />

          <button
            type="button"
            aria-label="返回卡片"
            title="返回卡片 (Esc)"
            class="studio-header-btn mobile-tap w-[2.125rem] px-0 bg-studio-panel border border-studio-border font-medium text-studio-ink hover:border-studio-accent/60 transition-colors shrink-0"
            @click="store.closeActiveSession()"
          >
            <span aria-hidden="true" class="material-symbols-outlined">arrow_back</span>
          </button>

          <div
            class="w-8 h-8 rounded-xl border flex items-center justify-center shrink-0"
            :class="!store.nodeAppearance(session.serverId).botColor ? 'bg-studio-accent-soft border-studio-accent/25 text-studio-accent' : undefined"
            :style="nodeAvatarBoxStyle(store.nodeAppearance(session.serverId).botColor)"
          >
            <BotIcon
              :size="20"
              :status="session.statusCategory"
              :shape="store.nodeAppearance(session.serverId).botShape"
              :color="store.nodeAppearance(session.serverId).botColor"
            />
          </div>

          <div class="min-w-0">
            <div class="flex min-w-0 items-center gap-2">
              <input
                v-if="editingTitle"
                v-model="titleDraft"
                type="text"
                class="min-w-0 w-full rounded aurora-surface border border-studio-accent px-2 py-0.5 text-base md:text-sm font-semibold text-studio-ink focus:outline-none"
                @keyup.enter="commitRename"
                @blur="commitRename"
              />
              <h2
                v-else
                class="min-w-0 text-sm font-semibold text-studio-ink truncate cursor-pointer hover:text-studio-accent"
                title="点击重命名会话"
                @click="startRename"
              >
                {{ session.title || `Session ${session.sessionId.slice(0, 8)}` }}
              </h2>
              <span
                v-if="session.statusCategory === 'running'"
                class="thinking-glass inline-flex min-w-0 max-w-[22rem] items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium text-studio-ink"
                :title="runningDetail || statusText(session.statusCategory)"
              >
                <span class="relative z-10 session-running-dots text-studio-accent" aria-hidden="true">
                  <span class="session-running-dot" />
                  <span class="session-running-dot" />
                  <span class="session-running-dot" />
                </span>
                <span class="relative z-10 shrink-0 text-studio-accent">{{ statusText(session.statusCategory) }}</span>
                <span
                  v-if="runningDetail"
                  class="relative z-10 min-w-0 truncate text-studio-muted"
                >
                  · {{ runningDetail }}
                </span>
                <span
                  v-if="session.jobs.length > 0"
                  class="relative z-10 shrink-0 rounded bg-studio-bg/80 border border-studio-border px-1 font-mono text-[10px] text-studio-ink"
                >
                  {{ session.jobs.length }} 后台
                </span>
              </span>
              <span
                v-else
                class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                :class="badgeClass(session.statusCategory)"
              >
                <StatusDot :status="session.statusCategory" />
                <span>{{ statusText(session.statusCategory) }}</span>
              </span>
            </div>
            <p class="mt-0.5 text-[11px] text-studio-muted truncate font-mono">
              {{ session.serverName }}
              <template v-if="session.cwd"> · {{ session.cwd }}</template>
            </p>
          </div>
        </div>

        <!-- Right Action Controls: Join Mais Bot, Fork, Export, Switcher -->
        <div class="flex shrink-0 items-center gap-1.5 lg:gap-2" role="group" aria-label="会话操作">
          <button
            v-if="store.currentUser"
            type="button"
            class="studio-header-btn mobile-tap shrink-0 border font-medium transition-colors"
            :class="isCurrentSessionJoined
              ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-accent hover:bg-studio-accent-soft/80'
              : 'border-studio-border bg-studio-panel text-studio-ink hover:border-studio-accent/60'"
            :disabled="membershipPending"
            :title="membershipNotice?.text || (isCurrentSessionJoined ? '点击从 Mais Bot 移除' : '将该会话加入到 Mais Bot')"
            :aria-label="isCurrentSessionJoined ? '已加入 Mais Bot' : '加入到 Mais Bot'"
            @click="toggleActiveSessionMaisBot"
          >
            <span class="material-symbols-outlined">smart_toy</span>
            <span>{{ membershipPending ? '处理中…' : isCurrentSessionJoined ? '已加入 Mais Bot' : '加入到 Mais Bot' }}</span>
          </button>

          <button
            type="button"
            class="studio-header-btn mobile-tap shrink-0 border border-studio-border bg-studio-panel font-medium text-studio-ink hover:border-studio-accent/60"
            title="从此处创建分支会话"
            aria-label="创建分支会话"
            @click="store.forkActiveSession()"
          >
            <span class="material-symbols-outlined">call_split</span>
            <span>分支</span>
          </button>

          <button
            type="button"
            class="studio-header-btn mobile-tap shrink-0 border border-studio-border bg-studio-panel font-medium text-studio-ink hover:border-studio-accent/60"
            title="导出会话日志"
            aria-label="导出会话日志"
            @click="store.exportActiveSession()"
          >
            <span class="material-symbols-outlined">download</span>
            <span>导出</span>
          </button>

          <button
            ref="switcherButton"
            type="button"
            class="studio-header-btn mobile-tap order-first shrink-0 border border-studio-border bg-studio-panel font-medium text-studio-ink hover:border-studio-accent/60 md:order-none"
            aria-controls="session-switcher"
            :aria-expanded="store.isDrawerOpen"
            @click="store.isDrawerOpen = true"
          >
            <span class="material-symbols-outlined text-studio-accent">dock_to_right</span>
            <span>切换会话</span>
          </button>
        </div>
      </div>
    </Teleport>

    <!-- Scrollable Message Stream & Live Status Panel -->
    <div ref="scrollContainerEl" :inert="store.isDrawerOpen" class="mobile-scroll-hidden min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 py-4 md:px-6 md:py-5 [overflow-wrap:anywhere]">
      <div class="max-w-3xl w-full mx-auto flex flex-col gap-5">
        <!-- Live Action / Summary Card -->
        <div v-if="session.statusCategory === 'error' || (session.statusCategory !== 'running' && !session.pendingApproval && !session.pendingQuestion)">
          <!-- Error -->
          <div
            v-if="session.statusCategory === 'error'"
            class="agent-liquid-glass-static rounded-2xl p-4 border-rose-500/35 flex flex-col gap-3"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 text-rose-300">
                <span class="material-symbols-outlined">warning</span>
                <span class="text-xs font-semibold">任务异常中断</span>
              </div>
              <span class="font-mono text-[11px] text-studio-muted">{{ session.stepLabel }}</span>
            </div>
            <p class="text-xs text-studio-ink/90 leading-relaxed">{{ session.lastError || session.summaryText }}</p>
            <div>
              <button
                type="button"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-400 text-slate-950 text-xs font-semibold hover:opacity-90"
                @click="store.retryErroredSession()"
              >
                <span class="material-symbols-outlined">refresh</span>
                <span>重试执行</span>
              </button>
            </div>
          </div>

          <!-- Idle Summary -->
          <div v-else class="agent-liquid-glass-static rounded-2xl px-4 py-3 flex items-center justify-between gap-3">
            <div class="flex items-center gap-2 min-w-0">
              <span class="material-symbols-outlined text-studio-accent">task_alt</span>
              <span class="text-xs text-studio-muted truncate">{{ session.summaryText }}</span>
            </div>
            <span class="font-mono text-[11px] text-studio-muted shrink-0">{{ formatTime(session.updatedAt) }}</span>
          </div>
        </div>

        <!-- Todo / Plan Progress Strip -->
        <div v-if="session.todos.length > 0" class="rounded-xl border border-studio-border bg-studio-panel/65 px-4 py-2.5 flex flex-col gap-1.5">
          <div class="text-[11px] font-semibold text-studio-muted flex items-center gap-1.5">
            <span class="material-symbols-outlined text-studio-accent">checklist</span>
            <span>执行计划 ({{ session.todos.filter(t => t.status === 'completed').length }}/{{ session.todos.length }})</span>
          </div>
          <div class="flex flex-wrap gap-2">
            <span
              v-for="(todo, i) in session.todos"
              :key="i"
              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px]"
              :class="todo.status === 'completed'
                ? 'border-studio-accent/35 bg-studio-accent-soft text-studio-accent'
                : todo.status === 'in_progress'
                  ? 'border-studio-accent/50 bg-studio-accent-soft text-studio-ink'
                  : 'border-studio-border bg-studio-bg/60 text-studio-muted'"
            >
              <span class="material-symbols-outlined ui-icon-sm">
                {{ todo.status === 'completed' ? 'check_circle' : todo.status === 'in_progress' ? 'pending' : 'radio_button_unchecked' }}
              </span>
              <span>{{ todo.content }}</span>
            </span>
          </div>
        </div>

        <!-- Initial History Loading State -->
        <div
          v-if="session.historyLoading && !session.historyLoaded"
          class="py-16 flex flex-col items-center justify-center gap-3 text-studio-muted"
        >
          <div class="agent-liquid-glass-static rounded-2xl px-6 py-4 flex items-center gap-3">
            <span class="material-symbols-outlined text-studio-accent animate-spin">progress_activity</span>
            <span class="text-sm text-studio-ink">正在读取历史会话…</span>
          </div>
        </div>

        <!-- History Load Error -->
        <div
          v-else-if="session.historyError && !session.historyLoaded"
          class="py-12 flex flex-col items-center justify-center gap-3"
        >
          <div class="rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-200 flex items-center gap-3">
            <span>读取历史会话失败：{{ session.historyError }}</span>
            <button
              type="button"
              class="px-2.5 py-1 rounded-lg border border-rose-400/40 text-rose-100 hover:bg-rose-500/20 shrink-0"
              @click="store.openSession(session.serverId, session.sessionId)"
            >
              重试
            </button>
          </div>
        </div>

        <!-- Load Older History Button -->
        <div v-if="session.hasMoreHistory" class="flex justify-center">
          <button
            type="button"
            :disabled="session.historyLoading"
            class="px-3 py-1 rounded-full border border-studio-border bg-studio-panel text-xs text-studio-muted hover:text-studio-ink disabled:opacity-60 inline-flex items-center gap-1.5"
            @click="store.loadOlderHistory()"
          >
            <span
              v-if="session.historyLoading"
              class="material-symbols-outlined ui-icon-sm text-studio-accent animate-spin"
            >
              progress_activity
            </span>
            <span>{{ session.historyLoading ? '正在读取更早历史…' : '加载更早历史消息' }}</span>
          </button>
        </div>

        <!-- Chat Messages -->
        <div class="flex flex-col gap-4">
          <template v-for="m in session.messages" :key="m.id">
            <!-- User Bubble -->
            <div
              v-if="m.role === 'user'"
              class="self-end flex flex-col items-end gap-1"
              :class="editingUserMessageId === m.id ? 'w-full max-w-[min(525px,85%)]' : 'max-w-[80%]'"
            >
              <div
                v-if="editingUserMessageId === m.id"
                class="w-full rounded-2xl border border-studio-accent bg-studio-panel p-3 flex flex-col gap-2"
              >
                <textarea
                  v-model="editingUserText"
                  data-user-edit-input
                  rows="3"
                  aria-label="编辑并重发消息"
                  class="w-full resize-y border-0 bg-transparent text-base md:text-sm leading-relaxed text-studio-ink focus:outline-none"
                  @keydown="handleEditUserKeydown"
                />
                <div class="flex justify-end gap-1.5 text-xs">
                  <button
                    type="button"
                    class="rounded-full px-3 py-1 text-studio-muted hover:bg-studio-bg/60 transition-colors"
                    @click="cancelEditUserMessage"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    class="rounded-full bg-studio-ink px-3.5 py-1 font-medium text-studio-bg disabled:opacity-40 transition-opacity"
                    :disabled="!editingUserText.trim()"
                    @click="submitEditUserMessage"
                  >
                    发送
                  </button>
                </div>
              </div>
              <template v-else>
                <div class="flex max-w-full items-center justify-end gap-1.5">
                <span
                  v-if="m.steerError"
                  role="img"
                  :aria-label="`引导失败：${m.steerError}`"
                  :title="m.steerError"
                  class="material-symbols-outlined shrink-0 text-[20px] text-rose-500"
                >error</span>
                <span
                  v-if="m.steerPending && !m.steerError"
                  role="img"
                  aria-label="正在插队等待响应"
                  title="正在插队等待响应"
                  class="material-symbols-outlined shrink-0 text-[20px] text-studio-accent motion-safe:animate-spin"
                >progress_activity</span>
                <div class="bg-studio-accent text-studio-on-accent font-medium rounded-2xl rounded-tr-sm px-4 py-2.5 text-sm leading-relaxed flex min-w-0 flex-col gap-2">
                  <ChatImageGallery
                    v-if="m.attachments?.some(a => a.kind === 'image')"
                    :images="m.attachments!"
                  />
                  <div v-if="m.attachments?.some(a => a.kind !== 'image')" class="flex flex-wrap gap-1.5">
                    <span
                      v-for="(att, idx) in m.attachments!.filter(a => a.kind !== 'image')"
                      :key="`${m.id}-file-${idx}`"
                      class="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-black/15 text-[11px] font-mono"
                    >
                      <span class="material-symbols-outlined ui-icon-sm">description</span>
                      <span class="truncate max-w-44">{{ att.name }}</span>
                    </span>
                  </div>
                  <div v-if="m.text || m.isSteer" class="whitespace-pre-wrap">
                    <span
                      v-if="m.isSteer"
                      role="img"
                      aria-label="引导"
                      title="引导"
                      class="material-symbols-outlined mr-1 align-[-2px] text-[16px] leading-none opacity-85"
                    >subdirectory_arrow_right</span><span v-if="m.text">{{ m.text }}</span>
                  </div>
                </div>
                </div>
                <div class="flex items-center gap-1 px-1">
                  <span class="font-mono text-[10px] text-studio-muted">你 · {{ formatTime(m.time) }}</span>
                  <div v-if="m.text.trim()" class="flex items-center gap-0.5 text-studio-muted">
                    <button
                      type="button"
                      class="inline-flex size-7 items-center justify-center rounded-md hover:bg-studio-panel hover:text-studio-ink transition-colors"
                      :aria-label="copiedMessageKey === m.id ? '已复制' : '复制消息'"
                      :title="copiedMessageKey === m.id ? '已复制' : '复制'"
                      @click="copyMessageText(m.id, m.text)"
                    >
                      <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">
                        {{ copiedMessageKey === m.id ? 'check' : 'content_copy' }}
                      </span>
                    </button>
                    <button
                      type="button"
                      class="inline-flex size-7 items-center justify-center rounded-md hover:bg-studio-panel hover:text-studio-ink transition-colors"
                      aria-label="编辑重发"
                      title="编辑重发"
                      @click="startEditUserMessage(m.id, m.text)"
                    >
                      <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">edit</span>
                    </button>
                  </div>
                </div>
              </template>
            </div>

            <!-- System Notice -->
            <div
              v-else-if="m.role === 'system-notice'"
              class="self-center max-w-[90%] rounded-xl px-3.5 py-2 text-xs border"
              :class="m.noticeKind === 'error'
                ? 'bg-rose-500/10 border-rose-500/35 text-rose-200'
                : 'bg-amber-500/10 border-amber-500/35 text-amber-200'"
            >
              {{ m.text }}
            </div>

            <!-- Assistant Bubble -->
            <div v-else class="self-start max-w-[88%] flex flex-col items-start gap-1.5">
              <div class="agent-liquid-glass-static rounded-2xl rounded-tl-sm px-4 py-3 text-sm text-studio-ink leading-relaxed flex flex-col gap-2.5 w-full">
                <!-- Collapsible Reasoning & Tool Calls -->
                <div
                  v-if="m.reasoning || (m.toolCalls && m.toolCalls.length > 0)"
                  class="rounded-xl border border-studio-border/80 bg-studio-bg/55 overflow-hidden"
                >
                  <button
                    type="button"
                    class="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] text-studio-muted hover:text-studio-ink"
                    :aria-expanded="Boolean(expandedReasoning[m.id])"
                    @click="expandedReasoning[m.id] = !expandedReasoning[m.id]"
                  >
                    <span class="inline-flex items-center gap-1.5 min-w-0">
                      <span class="material-symbols-outlined ui-icon-sm text-studio-accent shrink-0">psychology</span>
                      <span class="truncate">思考过程 (Reasoning)</span>
                      <span
                        v-if="m.toolCalls && m.toolCalls.length > 0"
                        class="inline-flex items-center gap-1 font-mono text-[10px] text-studio-muted/90 shrink-0"
                      >
                        <span
                          v-if="m.toolCalls.some(tc => toolStatus(tc, m.id) === 'running')"
                          class="w-1.5 h-1.5 rounded-full bg-studio-accent animate-ping"
                        />
                        <span>· {{ m.toolCalls.length }} 个工具调用</span>
                      </span>
                    </span>
                    <span class="material-symbols-outlined ui-icon-sm shrink-0">
                      {{ expandedReasoning[m.id] ? 'expand_less' : 'expand_more' }}
                    </span>
                  </button>
                  <div
                    v-if="expandedReasoning[m.id]"
                    class="px-3 pb-2.5 border-t border-studio-border/50 pt-2 flex flex-col gap-2"
                  >
                    <div v-if="m.reasoning" class="text-xs text-studio-muted whitespace-pre-wrap">
                      {{ m.reasoning }}
                    </div>

                    <div v-if="m.toolCalls && m.toolCalls.length > 0" class="flex flex-col gap-1.5">
                      <div
                        v-for="tc in m.toolCalls"
                        :key="tc.callId"
                        class="rounded-lg border border-studio-border/75 bg-studio-panel/60 overflow-hidden"
                      >
                        <button
                          type="button"
                          class="w-full px-2.5 py-1.5 flex items-center justify-between text-xs hover:bg-studio-bg/40 transition-colors"
                          @click="expandedTools[tc.callId] = !expandedTools[tc.callId]"
                        >
                          <span class="inline-flex items-center gap-2 font-mono text-[11px] min-w-0">
                            <span
                              class="w-1.5 h-1.5 rounded-full shrink-0"
                              :class="toolStatus(tc, m.id) === 'running' ? 'bg-studio-accent animate-ping' : toolStatus(tc, m.id) === 'failed' ? 'bg-rose-400' : toolStatus(tc, m.id) === 'unconfirmed' ? 'bg-studio-muted' : 'bg-studio-accent'"
                            />
                            <span class="text-studio-ink truncate">{{ tc.name }}</span>
                            <span class="text-studio-muted shrink-0">{{ toolStatusLabels[toolStatus(tc, m.id)] }}</span>
                          </span>
                          <span class="material-symbols-outlined ui-icon-sm text-studio-muted shrink-0">
                            {{ expandedTools[tc.callId] ? 'expand_less' : 'expand_more' }}
                          </span>
                        </button>
                        <div v-if="expandedTools[tc.callId]" class="px-2.5 pb-2 pt-1.5 border-t border-studio-border/50 flex flex-col gap-1.5 font-mono text-[11px]">
                          <div class="text-studio-muted break-all">Args: {{ tc.argumentsRaw }}</div>
                          <div v-if="tc.output" :class="tc.isError ? 'text-rose-300' : 'text-studio-ink'" class="whitespace-pre-wrap break-all">
                            {{ tc.output }}
                          </div>
                          <ChatImageGallery
                            v-if="tc.attachments?.length"
                            :images="tc.attachments"
                            compact
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <!-- Rendered Assistant Markdown -->
                <div
                  v-if="m.text.trim()"
                  class="dsh-markdown text-sm text-studio-ink"
                  v-html="renderSafeMarkdown(m.text, { imageContext: sessionMarkdownImageCtx })"
                  @click="onSessionMarkdownClick"
                />
                <ChatImageGallery
                  v-if="m.attachments?.some(a => a.kind === 'image')"
                  :images="m.attachments!"
                />
              </div>
              <div class="flex items-center gap-1 px-1">
                <span class="font-mono text-[10px] text-studio-muted">
                  {{ session.serverName }} · {{ formatTime(m.time) }}
                </span>
                <button
                  v-if="m.text.trim() && !m.isStreaming"
                  type="button"
                  class="inline-flex size-7 items-center justify-center rounded-md text-studio-muted hover:bg-studio-panel hover:text-studio-ink transition-colors"
                  :aria-label="copiedMessageKey === m.id ? '已复制' : '复制回复'"
                  :title="copiedMessageKey === m.id ? '已复制' : '复制'"
                  @click="copyMessageText(m.id, m.text)"
                >
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">
                    {{ copiedMessageKey === m.id ? 'check' : 'content_copy' }}
                  </span>
                </button>
                <MessageTtsButton
                  v-if="m.text.trim() && !m.isStreaming"
                  :message-key="`session-tts:${m.id}`"
                  :text="m.text"
                  class="text-studio-muted"
                />
              </div>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- Bottom Composer + QueueDock -->
    <div :inert="store.isDrawerOpen" class="mobile-safe-bottom shrink-0 bg-transparent px-3 pb-3 pt-1.5 md:px-6 md:pb-4">
      <div class="max-w-3xl mx-auto flex flex-col gap-2.5">
        <MaisInteractionCards
          v-if="session.pendingApproval || session.pendingQuestion"
          :bot-name="session.title || session.serverName"
          :pending-approval="session.pendingApproval"
          :pending-question="session.pendingQuestion"
          :accent-color="sessionBotColor"
          allow-cancel-question
          @respond-approval="store.respondApproval"
          @respond-question="answers => void store.respondQuestion(answers, { targetKey: session.key })"
          @cancel-question="() => void store.cancelQuestion({ targetKey: session.key })"
        />
        <MaisGoalBar
          v-if="session.goal"
          :goal="session.goal"
          :inset="false"
          @edit="objective => void store.updateSessionGoal({ kind: 'edit', objective })"
          @pause="void store.updateSessionGoal({ kind: 'pause' })"
          @resume="void store.updateSessionGoal({ kind: 'resume' })"
          @clear="void store.updateSessionGoal({ kind: 'clear' })"
        />
        <!-- QueueDock -->
        <div v-if="session.queue.length > 0" class="max-md:max-h-[min(8rem,24dvh)] max-md:overflow-y-auto max-md:overscroll-contain rounded-xl border border-studio-border bg-studio-bg/85 p-2.5 flex flex-col gap-1.5">
          <div class="text-[11px] font-semibold text-studio-muted flex items-center justify-between">
            <span>排队消息 ({{ session.queue.length }})</span>
          </div>
          <div
            v-for="item in session.queue"
            :key="item.id"
            class="text-xs bg-studio-panel px-2.5 py-1.5 rounded-lg border border-studio-border/70"
            :class="editingQueueId === item.id
              ? 'flex flex-col gap-2 border-studio-accent/50'
              : 'flex items-center justify-between gap-2'"
          >
            <textarea
              v-if="editingQueueId === item.id"
              :ref="setQueueEditEl"
              v-model="editingQueueText"
              rows="2"
              aria-label="编辑排队消息内容"
              placeholder="编辑排队消息…"
              class="w-full min-h-14 max-h-[8.75rem] resize-none overflow-y-auto aurora-surface rounded-lg border border-studio-accent/60 px-2.5 py-1.5 text-base md:text-sm leading-5 text-studio-ink focus:outline-none focus:border-studio-accent"
              @input="resizeQueueEditor"
              @keydown.enter.exact.prevent="saveEditQueue(item.id)"
              @keydown.esc.prevent="cancelEditQueue"
            />
            <span v-else class="min-w-0 flex-1 truncate text-studio-ink" :title="item.text">{{ item.text }}</span>

            <div v-if="editingQueueId === item.id" class="flex items-center justify-between gap-2">
              <span class="text-[10px] text-studio-muted select-none">Enter 保存 · Shift+Enter 换行 · Esc 取消</span>
              <div class="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  title="取消"
                  aria-label="取消编辑排队消息"
                  :disabled="savingQueueEdit"
                  class="inline-flex size-7 max-md:size-9 items-center justify-center rounded-md text-studio-muted transition-colors hover:bg-studio-bg/80 hover:text-studio-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-studio-accent disabled:opacity-40"
                  @click="cancelEditQueue"
                >
                  <span aria-hidden="true" class="material-symbols-outlined text-[16px]">close</span>
                </button>
                <button
                  type="button"
                  title="保存"
                  aria-label="保存排队消息"
                  :disabled="savingQueueEdit || !editingQueueText.trim()"
                  class="inline-flex size-7 max-md:size-9 items-center justify-center rounded-md text-studio-accent transition-colors hover:bg-studio-accent-soft focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-studio-accent disabled:opacity-40"
                  @click="saveEditQueue(item.id)"
                >
                  <span aria-hidden="true" class="material-symbols-outlined text-[17px]">check</span>
                </button>
              </div>
            </div>
            <div v-else class="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                title="编辑"
                aria-label="编辑排队消息"
                class="inline-flex size-7 max-md:size-9 items-center justify-center rounded-md text-studio-muted transition-colors hover:bg-studio-bg/80 hover:text-studio-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-studio-accent"
                @click="startEditQueue(item.id, item.text)"
              >
                <span aria-hidden="true" class="material-symbols-outlined text-[16px]">edit</span>
              </button>
              <button
                type="button"
                title="Steer（立即插话）"
                aria-label="插话发送排队消息"
                class="inline-flex size-7 max-md:size-9 items-center justify-center rounded-md text-studio-accent transition-colors hover:bg-studio-accent-soft focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-studio-accent"
                @click="store.updateQueueItem(item.id, { kind: 'steer' })"
              >
                <span aria-hidden="true" class="material-symbols-outlined text-[16px]">subdirectory_arrow_right</span>
              </button>
              <button
                type="button"
                title="删除"
                aria-label="删除排队消息"
                class="inline-flex size-7 max-md:size-9 items-center justify-center rounded-md text-rose-300/85 transition-colors hover:bg-rose-500/10 hover:text-rose-300 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-rose-300"
                @click="store.updateQueueItem(item.id, { kind: 'remove' })"
              >
                <span aria-hidden="true" class="material-symbols-outlined text-[16px]">delete</span>
              </button>
            </div>
          </div>
        </div>

        <DshComposer
          v-model="promptText"
          v-model:send-mode="sendMode"
          :running="session.running"
          :models="session.models"
          :presets="session.presets"
          :agent-preset="session.agentPreset"
          :has-queue="session.queue.length > 0"
          :menu-items="composerMenuItems"
          :accent-color="sessionBotColor"
          @submit="handleSubmitPrompt"
          @cancel="store.cancelActiveSession()"
          @select-model="selectModelFromComposer"
          @select-preset="selectPresetFromComposer"
        />
      </div>
    </div>

    <!-- Mobile Session Actions Bottom Sheet -->
    <Teleport to="body">
      <div
        v-if="mobileActionSheetOpen"
        class="mobile-sheet-scrim md:hidden"
        @click.self="mobileActionSheetOpen = false"
      >
        <div role="dialog" aria-modal="true" aria-label="会话操作" class="mobile-bottom-sheet" :style="sessionThemeStyle">
          <div class="mobile-sheet-handle" aria-hidden="true" />
          <div class="flex items-center justify-between gap-3 px-4 py-2.5">
            <div class="min-w-0">
              <div class="truncate text-sm font-semibold text-studio-ink">{{ session.title || `Session ${session.sessionId.slice(0, 8)}` }}</div>
              <div class="truncate text-[11px] text-studio-muted">{{ session.serverName }}<template v-if="session.cwd"> · {{ session.cwd }}</template></div>
            </div>
            <button type="button" aria-label="关闭会话操作" class="mobile-header-disc" @click="mobileActionSheetOpen = false">
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
            </button>
          </div>
          <div class="flex flex-col gap-1 px-3 pb-3">
            <button
              v-if="store.currentUser"
              type="button"
              class="flex min-h-[48px] items-center gap-3 rounded-xl px-3 text-left text-sm text-studio-ink active:bg-studio-bg/60 disabled:opacity-50"
              :disabled="membershipPending"
              @click="mobileActionSheetOpen = false; void toggleActiveSessionMaisBot()"
            >
              <span class="material-symbols-outlined" :class="isCurrentSessionJoined ? 'text-studio-accent' : 'text-studio-muted'">smart_toy</span>
              <span>{{ membershipPending ? '处理中…' : isCurrentSessionJoined ? '已加入 Mais Bot（点击移除）' : '加入到 Mais Bot' }}</span>
            </button>
            <button
              type="button"
              class="flex min-h-[48px] items-center gap-3 rounded-xl px-3 text-left text-sm text-studio-ink active:bg-studio-bg/60"
              @click="mobileActionSheetOpen = false; startRename()"
            >
              <span class="material-symbols-outlined text-studio-muted">edit</span>
              <span>重命名会话</span>
            </button>
            <button
              type="button"
              class="flex min-h-[48px] items-center gap-3 rounded-xl px-3 text-left text-sm text-studio-ink active:bg-studio-bg/60"
              @click="mobileActionSheetOpen = false; store.forkActiveSession()"
            >
              <span class="material-symbols-outlined text-studio-muted">call_split</span>
              <span>创建分支会话</span>
            </button>
            <button
              type="button"
              class="flex min-h-[48px] items-center gap-3 rounded-xl px-3 text-left text-sm text-studio-ink active:bg-studio-bg/60"
              @click="mobileActionSheetOpen = false; store.exportActiveSession()"
            >
              <span class="material-symbols-outlined text-studio-muted">download</span>
              <span>导出会话日志</span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Session switcher: bottom sheet on mobile, right drawer on desktop. -->
    <div
      v-if="store.isDrawerOpen"
      class="absolute inset-0 bg-black/45 backdrop-blur-[2px] z-20 transition-opacity"
      @click="store.isDrawerOpen = false"
    />
    <Transition name="session-switcher">
      <aside
        v-if="store.isDrawerOpen"
        id="session-switcher"
        role="dialog"
        aria-label="跨服务器会话切换"
        class="mobile-safe-bottom absolute inset-x-0 bottom-0 z-30 flex h-[min(85%,40rem)] min-h-0 flex-col rounded-t-2xl border-t border-studio-border bg-studio-panel/95 shadow-2xl backdrop-blur-2xl md:inset-x-auto md:inset-y-0 md:right-0 md:h-auto md:w-80 md:max-w-[85%] md:rounded-none md:border-t-0 md:border-l"
      >
        <div class="px-4 py-3.5 border-b border-studio-border flex items-center justify-between gap-2 shrink-0">
          <div class="flex items-center gap-2">
            <span class="material-symbols-outlined text-studio-accent">hub</span>
            <span class="text-xs font-semibold text-studio-ink">跨服务器会话切换</span>
            <span class="font-mono text-[10px] text-studio-muted px-1.5 py-0.5 rounded-full bg-studio-bg border border-studio-border">
              {{ store.workspaceSessions.length }}
            </span>
          </div>
          <div class="flex items-center gap-1">
            <button
              v-if="switcherServerGroups.length > 0"
              type="button"
              class="mobile-tap rounded-lg px-2 py-1 text-[11px] font-medium text-studio-muted hover:text-studio-ink hover:bg-studio-bg transition-colors"
              @click="toggleAllSwitcherServers"
            >
              {{ allSwitcherCollapsed ? '全部展开' : '全部收起' }}
            </button>
            <button
              ref="closeSwitcherButton"
              type="button"
              aria-label="关闭会话切换抽屉"
              class="mobile-tap size-7 rounded-lg text-studio-muted hover:text-studio-ink hover:bg-studio-bg flex items-center justify-center transition-colors"
              @click="store.isDrawerOpen = false"
            >
              <span aria-hidden="true" class="material-symbols-outlined">close</span>
            </button>
          </div>
        </div>

        <div class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain p-3">
          <div
            v-for="group in switcherServerGroups"
            :key="group.serverId"
            class="flex flex-col gap-2"
          >
            <button
              type="button"
              class="w-full flex items-center justify-between gap-2 rounded-xl border border-studio-border/80 bg-studio-bg/65 px-3 py-2 text-left hover:border-studio-accent/45 transition-colors"
              :aria-expanded="isSwitcherServerExpanded(group.serverId)"
              @click="toggleSwitcherServer(group.serverId)"
            >
              <div class="flex items-center gap-2 min-w-0">
                <span
                  aria-hidden="true"
                  class="material-symbols-outlined text-studio-muted transition-transform duration-150 shrink-0 text-[18px]"
                  :class="!isSwitcherServerExpanded(group.serverId) ? '-rotate-90' : ''"
                >
                  expand_more
                </span>
                <div
                  class="w-6 h-6 rounded-md border flex items-center justify-center shrink-0"
                  :class="!group.botColor ? 'bg-studio-accent-soft text-studio-accent border-studio-accent/20' : undefined"
                  :style="nodeAvatarBoxStyle(group.botColor)"
                >
                  <BotIcon
                    :size="14"
                    :shape="group.botShape"
                    :color="group.botColor"
                  />
                </div>
                <span class="text-xs font-semibold text-studio-ink truncate">{{ group.serverName }}</span>
                <span
                  v-if="group.runningCount > 0"
                  class="shrink-0 rounded-full bg-studio-accent-soft px-1.5 py-0.5 font-mono text-[10px] text-studio-accent"
                >
                  {{ group.runningCount }} 运行中
                </span>
              </div>
              <span class="font-mono text-[10px] text-studio-muted px-1.5 py-0.5 rounded-full bg-studio-panel border border-studio-border/70 shrink-0">
                {{ group.sessions.length }}
              </span>
            </button>

            <div v-if="isSwitcherServerExpanded(group.serverId)" class="flex flex-col gap-2 pl-2">
              <button
                v-for="item in group.sessions"
                :key="item.key"
                type="button"
                class="w-full text-left rounded-xl p-3 border transition-all flex flex-col gap-2"
                :class="item.key === session.key
                  ? 'bg-studio-accent-soft border-studio-accent/60 shadow-sm'
                  : 'agent-liquid-glass border-studio-border/80 hover:border-studio-accent/45'"
                @click="store.openSession(item.serverId, item.sessionId); store.isDrawerOpen = false"
              >
                <div class="flex items-start justify-between gap-2">
                  <div class="flex items-center gap-2.5 min-w-0">
                    <div
                      class="w-8 h-8 rounded-lg border flex items-center justify-center shrink-0"
                      :class="store.nodeAppearance(item.serverId).botColor
                        ? undefined
                        : (item.key === session.key ? 'bg-studio-accent text-studio-on-accent border-transparent' : 'bg-studio-accent-soft text-studio-accent border-studio-accent/20')"
                      :style="nodeAvatarBoxStyle(store.nodeAppearance(item.serverId).botColor)"
                    >
                      <BotIcon
                        :size="18"
                        :status="item.statusCategory"
                        :shape="store.nodeAppearance(item.serverId).botShape"
                        :color="store.nodeAppearance(item.serverId).botColor"
                      />
                    </div>
                    <div class="min-w-0">
                      <div class="text-xs font-semibold text-studio-ink truncate">
                        {{ item.title || `Session ${item.sessionId.slice(0, 8)}` }}
                      </div>
                      <div class="text-[10px] text-studio-muted truncate">
                        {{ item.modelLabel }}
                      </div>
                    </div>
                  </div>
                  <span
                    class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                    :class="badgeClass(item.statusCategory)"
                  >
                    <StatusDot :status="item.statusCategory" />
                    <span>{{ statusText(item.statusCategory) }}</span>
                  </span>
                </div>
                <p class="text-[11px] text-studio-muted line-clamp-2 leading-relaxed">{{ item.summaryText }}</p>
              </button>
            </div>
          </div>
        </div>
      </aside>
    </Transition>
  </section>
  <ImageLightbox
    v-if="previewImage"
    :src="previewImage.src"
    :alt="previewImage.alt"
    @close="previewImage = null"
  />
</template>


<style scoped>
.session-running-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
}

.session-running-dots--sm {
  gap: 2.5px;
}

.session-running-dot {
  width: 4px;
  height: 4px;
  border-radius: 9999px;
  background: currentColor;
  opacity: 0.4;
  animation: sessionRunningDotPulse 1.2s ease-in-out infinite;
}

.session-running-dots--sm .session-running-dot {
  width: 3.5px;
  height: 3.5px;
}

.session-running-dot:nth-child(2) {
  animation-delay: 0.18s;
}

.session-running-dot:nth-child(3) {
  animation-delay: 0.36s;
}

@keyframes sessionRunningDotPulse {
  0%, 80%, 100% {
    opacity: 0.35;
    transform: translateY(0) scale(0.85);
  }
  40% {
    opacity: 1;
    transform: translateY(-1.5px) scale(1.15);
  }
}

@media (prefers-reduced-motion: reduce) {
  .session-running-dot {
    animation: none;
    opacity: 0.8;
  }
}

@media (prefers-reduced-motion: no-preference) {
  .session-switcher-enter-active,
  .session-switcher-leave-active { transition: transform 200ms ease-out; }
  .session-switcher-enter-from,
  .session-switcher-leave-to { transform: translateY(100%); }

  @media (width >= 48rem) {
    .session-switcher-enter-from,
    .session-switcher-leave-to { transform: translateX(100%); }
  }
}
</style>
