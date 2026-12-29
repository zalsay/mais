<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { NodeStatus } from '@dsh-hub/protocol'
import { useHubStore } from '../stores/hubStore.js'
import type { HubSessionView, SessionStatusCategory } from '../types.js'
import { isWorkspaceVisibleSession, orderServerIdsByNodes, type SessionTitleGroup } from '../utils/sessionGroups.js'
import BotIcon from './BotIcon.vue'
import StatusDot from './StatusDot.vue'
import { effectiveBotColor, nodeAvatarBoxStyle, serverThemeStyle } from '../utils/botCatalog.js'
import { buildJoinedBotsList, buildRecentBotsList, formatRecentMessageTime, resolveSessionCardPreview, selectConnectionTargets, type ConnectionTarget, type JoinedBotItem, type RecentBotItem } from '../utils/botWorkspace.js'

const props = defineProps<{
  anchorEl: HTMLElement | null
}>()

const emit = defineEmits<{
  newSession: [serverId: string]
  openCoordinator: [trigger: HTMLElement]
}>()

const store = useHubStore()
const searchOpen = ref(Boolean(store.searchQuery))
const searchButton = ref<HTMLButtonElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const containerEl = ref<HTMLElement | null>(null)
const recentGridEl = ref<HTMLElement | null>(null)
const joinedGridEl = ref<HTMLElement | null>(null)
const gridEl = ref<HTMLElement | null>(null)
const svgWidth = ref(0)
const svgHeight = ref(0)
const originY = ref(200)
const expandedServers = ref<Set<string>>(new Set())
const expandedTitleGroups = ref<Set<string>>(new Set())

const sessionMenu = ref<string>()
const membershipPending = ref<string>()
const membershipNotice = ref<{ text: string; error?: true }>()
let membershipRequest: AbortController | undefined
let sessionMenuTrigger: HTMLButtonElement | undefined

function toggleSessionMenu(key: string, event: MouseEvent): void {
  sessionMenuTrigger = event.currentTarget as HTMLButtonElement
  sessionMenu.value = sessionMenu.value === key ? undefined : key
}

function closeSessionMenu(restoreFocus = false): void {
  sessionMenu.value = undefined
  if (restoreFocus) sessionMenuTrigger?.focus()
}

function dismissMenuOutside(event: PointerEvent): void {
  if (event.target instanceof Element && !event.target.closest('[data-mais-bot-session-menu]')) closeSessionMenu()
}

const joinedSessionKeys = computed(() =>
  new Set(store.maisBotSessions.map(item => `${item.serverId}::${item.sessionId}`)),
)

interface RecentBotCanvasCard {
  readonly bot: RecentBotItem
  readonly session?: HubSessionView
}

const recentBotCards = computed<RecentBotCanvasCard[]>(() => {
  const sessionByKey = new Map(store.sessions.map(s => [s.key, s]))
  const loadedServerIds = new Set<string>()
  for (const [serverId, load] of store.serverSessionLoads.entries()) {
    if (load.status === 'loaded') loadedServerIds.add(serverId)
  }
  const q = store.searchQuery.trim().toLowerCase()
  return buildRecentBotsList(
    store.recentBots,
    store.sessions,
    store.maisBotSessions,
    store.nodes,
    store.nodeAppearance,
    {
      hideMissingNodes: store.hubConnected && !store.nodesLoading && store.nodes.length > 0,
      loadedServerIds,
    },
  )
    .filter((bot) => {
      const session = sessionByKey.get(bot.key)
      if (store.serverFilter !== 'all' && bot.serverId !== store.serverFilter) return false
      if (store.statusFilter !== 'all' && bot.statusCategory !== store.statusFilter) return false
      if (!q) return true
      return (
        bot.displayName.toLowerCase().includes(q)
        || (bot.originalTitle ?? '').toLowerCase().includes(q)
        || bot.serverName.toLowerCase().includes(q)
        || (session?.cwd ?? bot.cwd ?? '').toLowerCase().includes(q)
        || (session?.summaryText ?? bot.summaryText ?? '').toLowerCase().includes(q)
        || (session?.lastMessageText ?? bot.lastMessageText ?? '').toLowerCase().includes(q)
      )
    })
    .map(bot => ({ bot, session: sessionByKey.get(bot.key) }))
})

interface JoinedBotCanvasCard {
  readonly bot: JoinedBotItem
  readonly session?: HubSessionView
}

const joinedBotCards = computed<JoinedBotCanvasCard[]>(() => {
  const sessionByKey = new Map(store.sessions.map(s => [s.key, s]))
  const q = store.searchQuery.trim().toLowerCase()
  return buildJoinedBotsList(
    store.maisBotSessions,
    store.sessions,
    store.nodes,
    store.nodeAppearance,
  )
    .filter((bot) => {
      const session = sessionByKey.get(bot.key)
      if (session && !isWorkspaceVisibleSession(session)) return false
      if (store.serverFilter !== 'all' && bot.serverId !== store.serverFilter) return false
      if (store.statusFilter !== 'all' && bot.statusCategory !== store.statusFilter) return false
      if (!q) return true
      return (
        bot.displayName.toLowerCase().includes(q)
        || bot.serverName.toLowerCase().includes(q)
        || (session?.cwd ?? '').toLowerCase().includes(q)
        || (session?.summaryText ?? '').toLowerCase().includes(q)
      )
    })
    .map(bot => ({ bot, session: sessionByKey.get(bot.key) }))
})

async function toggleBotMembership(session: { key: string; serverId: string; sessionId: string }): Promise<void> {
  if (membershipRequest) return
  closeSessionMenu(true)
  const joined = !joinedSessionKeys.value.has(session.key)
  const request = membershipRequest = new AbortController()
  membershipPending.value = session.key
  membershipNotice.value = undefined
  try {
    await store.setMaisBotSessionMembership(session, joined, request.signal)
    if (!request.signal.aborted) membershipNotice.value = { text: joined ? '已加入 Mais Bot。' : '已从 Mais Bot 移除。' }
  } catch (error) {
    if (!request.signal.aborted) membershipNotice.value = { text: error instanceof Error ? error.message : '未能更新 Mais Bot 会话。', error: true }
  } finally {
    if (membershipRequest === request) {
      membershipRequest = undefined
      membershipPending.value = undefined
    }
  }
}

const renamingBotKey = ref<string>()
const renameBotDraft = ref('')
const renameBotPending = ref(false)
let renameBotRequest: AbortController | undefined

function startRenameJoinedBot(bot: JoinedBotItem): void {
  if (bot.source !== 'web' || renameBotPending.value) return
  closeSessionMenu()
  renamingBotKey.value = bot.key
  renameBotDraft.value = bot.alias ?? bot.displayName
}

function cancelRenameJoinedBot(): void {
  renameBotRequest?.abort()
  renameBotRequest = undefined
  renamingBotKey.value = undefined
  renameBotPending.value = false
}

async function submitRenameJoinedBot(bot: JoinedBotItem, clearAlias = false): Promise<void> {
  if (bot.source !== 'web' || renameBotPending.value) return
  const nextName = clearAlias ? '' : renameBotDraft.value.trim()
  renameBotRequest?.abort()
  const request = renameBotRequest = new AbortController()
  renameBotPending.value = true
  membershipNotice.value = undefined
  try {
    await store.renameMaisBotSession(
      { serverId: bot.serverId, sessionId: bot.sessionId },
      nextName,
      request.signal,
    )
    if (!request.signal.aborted) {
      renamingBotKey.value = undefined
      membershipNotice.value = { text: nextName ? '已更新 Bot 名称（不影响远端 Agent 原名）。' : '已恢复 Bot 原名。' }
    }
  } catch (error) {
    if (!request.signal.aborted) {
      membershipNotice.value = { text: error instanceof Error ? error.message : '未能重命名 Bot。', error: true }
    }
  } finally {
    if (renameBotRequest === request) {
      renameBotRequest = undefined
      renameBotPending.value = false
    }
  }
}

watch(() => store.currentUser?.username, () => {
  membershipRequest?.abort()
  membershipNotice.value = undefined
})

interface ServerSessionGroup {
  readonly serverId: string
  readonly serverName: string
  readonly isDshNode: boolean
  readonly nodeStatus: NodeStatus
  readonly trusted: boolean
  readonly botShape?: string
  readonly botColor?: string
  readonly rttMs?: number
  readonly lastError?: string
  readonly sessionListStatus?: 'loading' | 'loaded' | 'error'
  readonly sessionListError?: string
  readonly groups: SessionTitleGroup[]
  readonly sessionCount: number
  readonly runningCount: number
  readonly pendingCount: number
  readonly errorCount: number
}

const startingServerId = ref<string | null>(null)
const startError = ref<{ serverId: string; message: string } | null>(null)
const recentBotsExpanded = ref(true)
const joinedBotsExpanded = ref(true)

function openBotCard(target: {
  readonly serverId: string
  readonly sessionId: string
  readonly title?: string
  readonly serverName?: string
  readonly modelLabel?: string
  readonly cwd?: string
  readonly summaryText?: string
  readonly lastMessageText?: string
  readonly lastMessageAt?: number
  readonly updatedAt?: number
}): void {
  store.recordRecentBot(target)
  void store.openSession(target.serverId, target.sessionId)
}

function removeRecentBotCard(key: string): void {
  closeSessionMenu(true)
  store.removeRecentBot(key)
}

async function startConversation(group: ServerSessionGroup): Promise<void> {
  if (group.nodeStatus !== 'online' || startingServerId.value) return
  if (group.isDshNode) {
    emit('newSession', group.serverId)
    return
  }
  startingServerId.value = group.serverId
  startError.value = null
  try {
    await store.createNewSession({ serverId: group.serverId, cwd: '/' })
  } catch (err) {
    startError.value = {
      serverId: group.serverId,
      message: err instanceof Error ? err.message : String(err),
    }
  } finally {
    if (startingServerId.value === group.serverId) {
      startingServerId.value = null
    }
  }
}

const sessionCountByServer = computed(() => {
  const counts = new Map<string, number>()
  for (const s of store.workspaceSessions) {
    counts.set(s.serverId, (counts.get(s.serverId) ?? 0) + 1)
  }
  return counts
})

function nodeStatusLabel(status: NodeStatus): string {
  switch (status) {
    case 'online': return '已连接'
    case 'connecting': return '连接中'
    default: return '已离线'
  }
}

function nodeStatusDotClass(status: NodeStatus): string {
  switch (status) {
    case 'online': return 'bg-studio-accent'
    case 'connecting': return 'bg-amber-400 animate-pulse'
    default: return 'bg-rose-400'
  }
}

function nodeStatusBadgeClass(status: NodeStatus): string {
  switch (status) {
    case 'online': return 'bg-studio-accent-soft text-studio-accent border-studio-accent/35'
    case 'connecting': return 'bg-amber-500/15 text-amber-300 border-amber-500/30'
    default: return 'bg-rose-500/15 text-rose-300 border-rose-500/30'
  }
}

function toggleServerFilter(serverId: string): void {
  store.serverFilter = store.serverFilter === serverId ? 'all' : serverId
}

const serverGroups = computed<ServerSessionGroup[]>(() => {
  const byServer = new Map<string, SessionTitleGroup[]>()
  for (const group of store.filteredSessionGroups) {
    const list = byServer.get(group.serverId)
    if (list) list.push(group)
    else byServer.set(group.serverId, [group])
  }

  const q = store.searchQuery.trim().toLowerCase()
  if (store.statusFilter === 'all') {
    for (const node of store.nodes) {
      if (byServer.has(node.serverId)) continue
      if (store.serverFilter !== 'all' && store.serverFilter !== node.serverId) continue
      if (q && !node.displayName.toLowerCase().includes(q) && !node.serverId.toLowerCase().includes(q)) continue
      byServer.set(node.serverId, [])
    }
  }

  const nodeMap = new Map(store.nodes.map(n => [n.serverId, n]))
  const result: ServerSessionGroup[] = []
  for (const serverId of orderServerIdsByNodes(byServer.keys(), store.nodes.map(n => n.serverId))) {
    const titleGroups = byServer.get(serverId)!
    const node = nodeMap.get(serverId)
    const sessions = titleGroups.flatMap(group => group.sessions)
    const load = store.serverSessionLoads.get(serverId)
    const appearance = store.nodeAppearance(serverId)
    result.push({
      serverId,
      serverName: node?.displayName || titleGroups[0]?.serverName || serverId,
      isDshNode: Boolean(node?.dshCapabilities),
      nodeStatus: node?.status ?? 'offline',
      trusted: Boolean(node?.trust?.trusted),
      botShape: appearance.botShape,
      botColor: appearance.botColor,
      rttMs: node?.rttMs,
      lastError: node?.lastError,
      sessionListStatus: load?.status,
      sessionListError: load?.status === 'error' ? load.message : undefined,
      groups: titleGroups,
      sessionCount: sessions.length,
      runningCount: sessions.filter(s => s.statusCategory === 'running').length,
      pendingCount: sessions.filter(s => s.statusCategory === 'pending').length,
      errorCount: sessions.filter(s => s.statusCategory === 'error').length,
    })
  }
  return result
})

const allExpanded = computed(() =>
  serverGroups.value.length > 0 && serverGroups.value.every(group => expandedServers.value.has(group.serverId)),
)

function isCollapsed(serverId: string): boolean {
  return !expandedServers.value.has(serverId)
}

function toggleServerGroup(serverId: string): void {
  const next = new Set(expandedServers.value)
  if (next.has(serverId)) next.delete(serverId)
  else next.add(serverId)
  expandedServers.value = next
}

function toggleAllGroups(): void {
  expandedServers.value = allExpanded.value
    ? new Set()
    : new Set(serverGroups.value.map(group => group.serverId))
}

watch(
  () => store.nodes.filter(node => node.status === 'online' && expandedServers.value.has(node.serverId)).map(node => node.serverId),
  (ids, previous) => {
    for (const id of ids) if (!previous.includes(id)) void store.loadServerSessions(id)
  },
)

function isTitleGroupExpanded(groupKey: string): boolean {
  return expandedTitleGroups.value.has(groupKey)
}

function toggleTitleGroup(groupKey: string): void {
  const next = new Set(expandedTitleGroups.value)
  if (next.has(groupKey)) next.delete(groupKey)
  else next.add(groupKey)
  expandedTitleGroups.value = next
}

interface CurveSpec {
  readonly id: string
  readonly d: string
  readonly status: SessionStatusCategory
  readonly delay: string
}

const curves = ref<CurveSpec[]>([])

function badgeClass(status: SessionStatusCategory): string {
  switch (status) {
    case 'running':
      return 'bg-studio-accent-soft text-studio-accent border border-studio-accent/30'
    case 'pending':
      return 'bg-amber-500/15 text-amber-300 border border-amber-500/25'
    case 'error':
      return 'bg-rose-500/15 text-rose-300 border border-rose-500/25'
    default:
      return 'bg-studio-panel/70 text-studio-muted border border-studio-border'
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

const updatedAtFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function formatUpdatedAt(updatedAt: number): string {
  return updatedAt > 0 && updatedAt <= 8.64e15 ? updatedAtFormat.format(updatedAt) : '更新时间未知'
}

function cardPreviewText(
  session: Pick<HubSessionView, 'lastMessageText' | 'lastError' | 'summaryText'> | undefined,
  online = true,
  key?: string,
): string {
  return resolveSessionCardPreview(session, {
    online,
    loading: Boolean(key && store.previewLoadingKeys.has(key)),
  })
}

function recentCardPreviewText(bot: RecentBotItem, session: HubSessionView | undefined): string {
  return cardPreviewText(
    session ?? {
      summaryText: bot.summaryText ?? '',
      lastMessageText: bot.lastMessageText,
    },
    bot.online,
    bot.key,
  )
}

function cardPreviewTimestamp(
  session: Pick<HubSessionView, 'lastMessageAt' | 'updatedAt'> | undefined,
  fallbackUpdatedAt?: number,
): number {
  return session?.lastMessageAt || session?.updatedAt || fallbackUpdatedAt || 0
}

function cardPreviewTime(
  session: Pick<HubSessionView, 'lastMessageAt' | 'updatedAt'> | undefined,
  fallbackUpdatedAt?: number,
): string {
  return formatRecentMessageTime(cardPreviewTimestamp(session, fallbackUpdatedAt))
}

function closeSearch(): void {
  searchOpen.value = false
  store.searchQuery = ''
  searchButton.value?.focus()
}

async function toggleSearch(): Promise<void> {
  if (searchOpen.value) {
    closeSearch()
    return
  }
  searchOpen.value = true
  await nextTick()
  searchInput.value?.focus()
}

function toggleFilter(filter: 'all' | SessionStatusCategory): void {
  store.statusFilter = store.statusFilter === filter && filter !== 'all' ? 'all' : filter
}

function drawConnections(): void {
  const container = containerEl.value
  const grid = gridEl.value
  const joinedGrid = joinedGridEl.value
  const recentGrid = recentGridEl.value
  if (!container || (!grid && !joinedGrid && !recentGrid)) {
    curves.value = []
    return
  }

  const containerRect = container.getBoundingClientRect()
  const scrollTop = container.scrollTop
  const scrollLeft = container.scrollLeft

  svgWidth.value = container.scrollWidth
  svgHeight.value = container.scrollHeight

  if (props.anchorEl) {
    const anchorRect = props.anchorEl.getBoundingClientRect()
    originY.value = Math.max(
      80,
      Math.min(containerRect.height - 80, anchorRect.top - containerRect.top + scrollTop + anchorRect.height / 2),
    )
  }

  const recentByKey = new Map(recentBotCards.value.map(entry => [entry.bot.key, entry.bot]))
  const recentTargets: ConnectionTarget<HTMLElement>[] = []
  recentGrid?.querySelectorAll<HTMLElement>('[data-recent-session-key]').forEach((card) => {
    const key = card.dataset.recentSessionKey ?? ''
    const bot = recentByKey.get(key)
    if (!bot) return
    recentTargets.push({ key, status: bot.statusCategory, target: card })
  })

  const joinedByKey = new Map(joinedBotCards.value.map(entry => [entry.bot.key, entry.bot]))
  const joinedTargets: ConnectionTarget<HTMLElement>[] = []
  joinedGrid?.querySelectorAll<HTMLElement>('[data-joined-session-key]').forEach((card) => {
    const key = card.dataset.joinedSessionKey ?? ''
    const bot = joinedByKey.get(key)
    if (!bot) return
    joinedTargets.push({ key, status: bot.statusCategory, target: card })
  })

  const cardSessions = new Map(store.filteredSessionGroups.map(group => [group.primary.key, group.primary]))
  const serverTargets: ConnectionTarget<HTMLElement>[] = []
  grid?.querySelectorAll<HTMLElement>('[data-session-key]').forEach((card) => {
    const key = card.dataset.sessionKey ?? ''
    const session = cardSessions.get(key)
    if (!session) return
    serverTargets.push({ key, status: session.statusCategory, target: card })
  })

  const nextCurves: CurveSpec[] = selectConnectionTargets(recentTargets, joinedTargets, serverTargets).map((entry, idx) => {
    const rect = entry.target.getBoundingClientRect()
    const endX = rect.left - containerRect.left + scrollLeft
    const endY = rect.top - containerRect.top + scrollTop + rect.height / 2
    const cp1X = endX * 0.42
    const cp2X = endX * 0.58
    const d = `M 0 ${originY.value} C ${cp1X} ${originY.value}, ${cp2X} ${endY}, ${endX} ${endY}`
    return {
      id: `conn-${idx}`,
      d,
      status: entry.status,
      delay: `${(idx * 0.35).toFixed(2)}s`,
    }
  })
  curves.value = nextCurves
}

let resizeObserver: ResizeObserver | undefined

onMounted(() => {
  if (store.hubConnected && store.maisBotAccessAvailable === null && !store.maisBotSessionsLoading) {
    void store.refreshMaisBotSessions()
  }
  if (store.hubConnected && store.currentUser) {
    void store.refreshRecentBotsFromServer()
  }
  void nextTick(() => requestAnimationFrame(drawConnections))
  window.addEventListener('resize', drawConnections)
  window.addEventListener('pointerdown', dismissMenuOutside)
  if (containerEl.value) {
    resizeObserver = new ResizeObserver(() => requestAnimationFrame(drawConnections))
    resizeObserver.observe(containerEl.value)
  }
})

onUnmounted(() => {
  membershipRequest?.abort()
  window.removeEventListener('resize', drawConnections)
  window.removeEventListener('pointerdown', dismissMenuOutside)
  resizeObserver?.disconnect()
})

watch(
  () => [
    store.hubConnected,
    recentBotsExpanded.value,
    recentBotCards.value,
    joinedBotsExpanded.value,
    joinedBotCards.value,
    expandedServers.value,
    expandedTitleGroups.value,
    serverGroups.value,
  ],
  () => {
    if (!store.hubConnected) return
    const targets: Array<{ serverId: string; sessionId: string }> = []
    if (recentBotsExpanded.value) {
      for (const entry of recentBotCards.value) {
        targets.push({ serverId: entry.bot.serverId, sessionId: entry.bot.sessionId })
      }
    }
    if (joinedBotsExpanded.value) {
      for (const entry of joinedBotCards.value) {
        targets.push({ serverId: entry.bot.serverId, sessionId: entry.bot.sessionId })
      }
    }
    for (const group of serverGroups.value) {
      if (isCollapsed(group.serverId)) continue
      for (const titleGroup of group.groups) {
        const list = isTitleGroupExpanded(titleGroup.key) ? titleGroup.sessions : [titleGroup.primary]
        for (const item of list) {
          targets.push({ serverId: item.serverId, sessionId: item.sessionId })
        }
      }
    }
    store.ensureSessionPreviews(targets)
  },
  { immediate: true },
)

watch(
  () => [
    recentBotCards.value,
    recentBotsExpanded.value,
    joinedBotCards.value,
    joinedBotsExpanded.value,
    renamingBotKey.value,
    store.previewLoadingKeys,
    serverGroups.value,
    searchOpen.value,
    expandedServers.value,
    expandedTitleGroups.value,
    props.anchorEl,
  ],
  () => {
    void nextTick(() => requestAnimationFrame(drawConnections))
  },
)
</script>

<template>
  <section
    ref="containerEl"
    class="mobile-scroll-hidden relative flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 pb-4 pt-0 md:gap-6 md:px-6 md:py-6 lg:px-12 lg:py-8 mobile-safe-bottom"
    @scroll="drawConnections"
  >
    <!-- Unified Mobile Top Bar (cc-sandbox MOBILE-01) -->
    <header class="mobile-topbar -mx-3 md:hidden">
      <div class="mobile-topbar__side">
        <button
          type="button"
          class="mobile-header-disc"
          aria-label="打开 Mais Bot 调度"
          @click="emit('openCoordinator', $event.currentTarget as HTMLElement)"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">smart_toy</span>
        </button>
      </div>
      <div class="mobile-topbar__center">
        <span class="mobile-topbar__title">工作台</span>
        <span class="mobile-topbar__sub">{{ store.onlineNodesCount }}/{{ store.nodes.length }} 台节点在线</span>
      </div>
      <div class="mobile-topbar__side mobile-topbar__side--right">
        <div class="mobile-header-capsule">
          <button
            type="button"
            class="mobile-header-disc"
            :aria-label="searchOpen ? '关闭搜索' : '搜索会话'"
            @click="toggleSearch"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">search</span>
          </button>
          <button
            v-if="serverGroups.length > 0"
            type="button"
            class="mobile-header-disc"
            :aria-label="allExpanded ? '全部收起' : '全部展开'"
            @click="toggleAllGroups"
          >
            <span
              aria-hidden="true"
              class="material-symbols-outlined ui-icon-sm transition-transform duration-150"
              :class="allExpanded ? '' : '-rotate-90'"
            >
              expand_more
            </span>
          </button>
        </div>
      </div>
    </header>
    <div v-if="membershipNotice" class="studio-dropdown-panel sticky top-0 z-40 flex items-center justify-between gap-3 px-3 py-2 text-xs"
      :role="membershipNotice.error ? 'alert' : 'status'"
      :class="membershipNotice.error ? 'text-rose-400' : 'text-studio-accent'">
      <span>{{ membershipNotice.text }}</span>
      <button type="button" aria-label="关闭提示" class="text-studio-muted hover:text-studio-ink" @click="membershipNotice = undefined">×</button>
    </div>
    <!-- Dynamic SVG Bezier Curves -->
    <svg
      :width="svgWidth"
      :height="svgHeight"
      class="pointer-events-none absolute inset-0 z-0 hidden md:block"
      aria-hidden="true"
    >
      <defs>
        <filter id="conn-glow" x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="2.5" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      <g v-for="curve in curves" :key="curve.id">
        <template v-if="curve.status === 'running'">
          <path
            :id="curve.id"
            :d="curve.d"
            fill="none"
            stroke="var(--color-studio-accent)"
            stroke-opacity="0.45"
            stroke-width="1.75"
            stroke-linecap="round"
          />
          <circle r="3.5" fill="var(--color-studio-accent)" filter="url(#conn-glow)">
            <animateMotion dur="2.2s" :begin="curve.delay" repeatCount="indefinite">
              <mpath :href="`#${curve.id}`" />
            </animateMotion>
          </circle>
        </template>
        <template v-else-if="curve.status === 'pending'">
          <path
            :id="curve.id"
            :d="curve.d"
            fill="none"
            stroke="rgba(251, 191, 36, 0.42)"
            stroke-width="1.5"
            stroke-dasharray="5 5"
          />
          <circle r="3" fill="#FBBF24" filter="url(#conn-glow)">
            <animateMotion dur="3.0s" repeatCount="indefinite">
              <mpath :href="`#${curve.id}`" />
            </animateMotion>
          </circle>
        </template>
        <path
          v-else-if="curve.status === 'error'"
          :d="curve.d"
          fill="none"
          stroke="rgba(251, 113, 133, 0.28)"
          stroke-width="1.25"
          stroke-dasharray="3 5"
        />
        <path
          v-else
          :d="curve.d"
          fill="none"
          stroke="var(--color-studio-border)"
          stroke-opacity="0.55"
          stroke-width="1"
        />
      </g>

      <circle cx="2" :cy="originY" r="10" fill="var(--color-studio-accent-soft)" />
      <circle cx="2" :cy="originY" r="4.5" fill="var(--color-studio-accent)" filter="url(#conn-glow)" />
    </svg>

    <!-- Canvas Top Title & Filter Bar -->
    <div class="relative z-10 mx-auto grid w-full max-w-5xl shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2.5 md:grid-cols-[auto_minmax(0,1fr)_auto] md:gap-4">
      <h2 class="hidden md:inline-flex col-start-1 row-start-1 min-h-7 items-center whitespace-nowrap text-lg leading-none font-semibold text-studio-ink">所有会话</h2>

      <div class="hidden md:flex col-start-2 row-start-1 items-center justify-self-end gap-2 md:col-start-3">
        <button
          ref="searchButton"
          type="button"
          class="grid size-7 max-md:min-h-9 max-md:min-w-9 shrink-0 place-items-center rounded-full border bg-studio-panel/70 transition-colors hover:border-studio-accent/45 hover:text-studio-ink"
          :class="searchOpen ? 'border-studio-accent/55 text-studio-accent' : 'border-studio-border text-studio-muted'"
          aria-controls="session-canvas-search"
          :aria-label="searchOpen ? '关闭搜索' : '搜索会话'"
          :aria-expanded="searchOpen"
          @click="toggleSearch"
        >
          <span aria-hidden="true" class="material-symbols-outlined">search</span>
        </button>
        <button
          v-if="serverGroups.length > 0"
          type="button"
          class="inline-flex h-7 max-md:min-h-9 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-studio-border bg-studio-panel/70 px-3 text-xs font-medium leading-none text-studio-muted transition-colors hover:border-studio-accent/45 hover:text-studio-ink"
          @click="toggleAllGroups"
        >
          <span
            aria-hidden="true"
            class="material-symbols-outlined transition-transform duration-150"
            :class="allExpanded ? '' : '-rotate-90'"
          >
            expand_more
          </span>
          <span>{{ allExpanded ? '全部收起' : '全部展开' }}</span>
        </button>
      </div>

      <input
        v-show="searchOpen"
        id="session-canvas-search"
        ref="searchInput"
        v-model="store.searchQuery"
        type="text"
        enterkeyhint="search"
        placeholder="搜索已加载的会话 / 服务器…"
        aria-label="过滤会话"
        class="mobile-tap col-span-2 row-start-2 w-full rounded-full border border-studio-border aurora-surface px-3 py-1 text-base text-studio-ink placeholder:text-studio-muted focus:border-studio-accent focus:outline-none md:col-span-3 md:text-sm"
        @keydown.esc.stop.prevent="closeSearch"
      />

      <div
        class="mobile-scroll-hidden col-span-2 flex min-w-0 flex-nowrap overflow-x-auto items-center gap-2 pb-0.5 md:pb-0 md:flex-wrap md:col-start-2 md:col-end-3 md:row-start-1 md:justify-end"
        :class="searchOpen ? 'max-md:row-start-3' : 'max-md:row-start-2'"
      >
        <button
          type="button"
          class="inline-flex h-7 max-md:min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium leading-none transition-colors"
          :class="store.statusFilter === 'all'
            ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-ink'
            : 'border-studio-border bg-studio-panel/70 text-studio-muted hover:text-studio-ink'"
          @click="toggleFilter('all')"
        >
          <span>全部 {{ store.titleGroupStatusCounts.all }} 组</span>
        </button>

        <button
          type="button"
          class="inline-flex h-7 max-md:min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium leading-none transition-colors"
          :class="store.statusFilter === 'running'
            ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-ink'
            : 'border-studio-border bg-studio-panel/70 text-studio-muted hover:text-studio-ink'"
          @click="toggleFilter('running')"
        >
          <StatusDot status="running" />
          <span>{{ store.titleGroupStatusCounts.running }} 组运行中</span>
        </button>

        <button
          type="button"
          class="inline-flex h-7 max-md:min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium leading-none transition-colors"
          :class="store.statusFilter === 'pending'
            ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-ink'
            : 'border-studio-border bg-studio-panel/70 text-studio-muted hover:text-studio-ink'"
          @click="toggleFilter('pending')"
        >
          <StatusDot status="pending" />
          <span>{{ store.titleGroupStatusCounts.pending }} 组待确认</span>
        </button>

        <button
          type="button"
          class="inline-flex h-7 max-md:min-h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium leading-none transition-colors"
          :class="store.statusFilter === 'error'
            ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-ink'
            : 'border-studio-border bg-studio-panel/70 text-studio-muted hover:text-studio-ink'"
          @click="toggleFilter('error')"
        >
          <StatusDot status="error" />
          <span>{{ store.titleGroupStatusCounts.error }} 组需处理</span>
        </button>
      </div>
    </div>

    <!-- DSH Services Status Strip -->
    <div
      v-if="store.nodes.length > 0"
      class="mobile-scroll-hidden relative z-10 mx-auto w-full max-w-5xl shrink-0 rounded-xl border border-studio-border/80 bg-studio-panel/60 px-3 py-2 flex flex-nowrap overflow-x-auto md:flex-wrap md:px-3.5 md:py-2.5 items-center gap-2 transition-all"
    >
      <button
        type="button"
        class="inline-flex h-7 max-md:min-h-9 shrink-0 whitespace-nowrap items-center gap-1.5 rounded-full border px-2 text-xs font-medium transition-colors"
        :class="store.serverFilter !== 'all'
          ? 'border-studio-accent/60 bg-studio-accent-soft text-studio-ink cursor-pointer'
          : 'border-transparent text-studio-muted cursor-default'"
        :aria-label="store.serverFilter !== 'all' ? '显示全部服务' : `在线服务 ${store.onlineNodesCount}/${store.nodes.length}`"
        :title="store.serverFilter !== 'all' ? '点击显示全部服务' : `在线服务 ${store.onlineNodesCount}/${store.nodes.length}`"
        @click="store.serverFilter !== 'all' ? (store.serverFilter = 'all') : undefined"
      >
        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm text-studio-accent">dns</span>
        <span class="font-mono text-[11px] text-studio-ink">{{ store.onlineNodesCount }}/{{ store.nodes.length }}</span>
      </button>

      <button
        v-for="node in store.nodes"
        :key="node.serverId"
        type="button"
        class="inline-flex h-7 max-md:min-h-9 shrink-0 whitespace-nowrap items-center gap-1.5 rounded-full border px-2.5 text-xs leading-none transition-colors"
        :class="store.serverFilter === node.serverId
          ? 'border-studio-accent/60 bg-studio-accent-soft text-studio-ink'
          : 'border-studio-border bg-studio-bg/80 text-studio-muted hover:border-studio-accent/40 hover:text-studio-ink'"
        :style="store.serverFilter === node.serverId ? serverThemeStyle(store.nodeAppearance(node.serverId).botColor) : undefined"
        :title="node.lastError || `${node.displayName} (${node.serverId}) · ${nodeStatusLabel(node.status)}`"
        @click="toggleServerFilter(node.serverId)"
      >
        <BotIcon
          :size="15"
          :shape="store.nodeAppearance(node.serverId).botShape"
          :color="store.nodeAppearance(node.serverId).botColor"
          :class="!store.nodeAppearance(node.serverId).botColor ? 'text-studio-accent' : undefined"
        />
        <span class="font-medium text-studio-ink truncate max-w-28 md:max-w-36">{{ node.displayName }}</span>
        <span
          class="material-symbols-outlined ui-icon-sm shrink-0"
          :class="node.status === 'online'
            ? 'text-emerald-400'
            : node.status === 'connecting'
              ? 'text-amber-300 animate-spin'
              : 'text-rose-400'"
          :aria-label="nodeStatusLabel(node.status)"
          :title="nodeStatusLabel(node.status)"
        >
          {{ node.status === 'online' ? 'wifi' : node.status === 'connecting' ? 'sync' : 'wifi_off' }}
        </span>
        <span class="font-mono text-[10px] text-studio-muted shrink-0">
          · {{ sessionCountByServer.get(node.serverId) ?? 0 }}
        </span>
      </button>
    </div>

    <!-- Recent Bot Session Cards -->
    <div
      v-if="recentBotCards.length > 0"
      aria-label="最近进入对话的 Bot"
      class="relative z-10 mx-auto flex w-full max-w-5xl flex-col gap-3"
    >
      <div class="w-full flex items-center justify-between gap-2 px-3 py-2 md:px-4 rounded-xl border border-studio-border/80 bg-studio-panel/75 hover:border-studio-accent/45 transition-colors">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-2 text-left rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
          :aria-expanded="recentBotsExpanded"
          @click="recentBotsExpanded = !recentBotsExpanded"
        >
          <span
            aria-hidden="true"
            class="material-symbols-outlined text-studio-muted transition-transform duration-150 shrink-0"
            :class="!recentBotsExpanded ? '-rotate-90' : ''"
          >
            expand_more
          </span>
          <span aria-hidden="true" class="material-symbols-outlined text-studio-accent ui-icon-sm shrink-0">history</span>
          <span class="text-xs font-medium text-studio-ink truncate">最近</span>
          <span class="font-mono text-[11px] text-studio-muted px-2 py-0.5 rounded-full bg-studio-bg/60 border border-studio-border/60 shrink-0">
            {{ recentBotCards.length }}
          </span>
        </button>
        <button
          type="button"
          aria-label="清空最近列表"
          class="mobile-tap shrink-0 rounded-md px-2 py-0.5 text-[11px] text-studio-muted transition-colors hover:bg-studio-bg/60 hover:text-studio-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
          @click="store.clearRecentBots()"
        >
          清空
        </button>
      </div>

      <div v-if="recentBotsExpanded" ref="recentGridEl" class="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fill,minmax(min(100%,15.5rem),1fr))] md:gap-5">
        <article
          v-for="{ bot, session } in recentBotCards"
          :key="`recent::${bot.key}`"
          :data-recent-session-key="bot.key"
          :class="sessionMenu === `recent::${bot.key}` ? 'relative z-20' : undefined"
          class="relative agent-liquid-glass rounded-2xl p-4 md:p-5 min-w-0 flex flex-col"
        >
          <div
            role="button"
            tabindex="0"
            class="group flex flex-1 flex-col justify-between gap-4 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
            @click="openBotCard({
              serverId: bot.serverId,
              sessionId: bot.sessionId,
              title: session?.title ?? bot.originalTitle,
              serverName: session?.serverName ?? bot.serverName,
              modelLabel: session?.modelLabel ?? bot.modelLabel,
              cwd: session?.cwd ?? bot.cwd,
              summaryText: session?.summaryText ?? bot.summaryText,
              lastMessageText: session?.lastMessageText ?? bot.lastMessageText,
              lastMessageAt: session?.lastMessageAt ?? bot.lastMessageAt,
              updatedAt: session?.updatedAt ?? bot.updatedAt,
            })"
            @keydown.enter.prevent="openBotCard({
              serverId: bot.serverId,
              sessionId: bot.sessionId,
              title: session?.title ?? bot.originalTitle,
              serverName: session?.serverName ?? bot.serverName,
              modelLabel: session?.modelLabel ?? bot.modelLabel,
              cwd: session?.cwd ?? bot.cwd,
              summaryText: session?.summaryText ?? bot.summaryText,
              lastMessageText: session?.lastMessageText ?? bot.lastMessageText,
              lastMessageAt: session?.lastMessageAt ?? bot.lastMessageAt,
              updatedAt: session?.updatedAt ?? bot.updatedAt,
            })"
            @keydown.space.prevent="openBotCard({
              serverId: bot.serverId,
              sessionId: bot.sessionId,
              title: session?.title ?? bot.originalTitle,
              serverName: session?.serverName ?? bot.serverName,
              modelLabel: session?.modelLabel ?? bot.modelLabel,
              cwd: session?.cwd ?? bot.cwd,
              summaryText: session?.summaryText ?? bot.summaryText,
              lastMessageText: session?.lastMessageText ?? bot.lastMessageText,
              lastMessageAt: session?.lastMessageAt ?? bot.lastMessageAt,
              updatedAt: session?.updatedAt ?? bot.updatedAt,
            })"
          >
            <div class="flex flex-col gap-3">
              <div class="flex items-start justify-between gap-2 pr-8">
                <div class="flex items-center gap-3 min-w-0">
                  <div
                    class="w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 transition-all"
                    :class="effectiveBotColor(bot.botColor, bot.online) || (bot.botShape && bot.botShape !== 'bot')
                      ? 'group-hover:scale-105'
                      : 'bg-studio-accent-soft text-studio-accent border-studio-accent/20 group-hover:bg-studio-accent group-hover:text-studio-on-accent'"
                    :style="nodeAvatarBoxStyle(effectiveBotColor(bot.botColor, bot.online)) ?? (bot.botShape && bot.botShape !== 'bot' ? {
                      backgroundColor: 'var(--color-studio-accent-soft)',
                      borderColor: 'color-mix(in srgb, var(--color-studio-accent) 24%, transparent)',
                      color: 'var(--color-studio-accent)',
                    } : undefined)"
                  >
                    <BotIcon
                      :size="22"
                      :status="bot.online ? bot.statusCategory : 'idle'"
                      :shape="bot.botShape"
                      :color="effectiveBotColor(bot.botColor, bot.online)"
                    />
                  </div>
                  <div class="min-w-0">
                    <h3 class="text-sm font-semibold text-studio-ink truncate">
                      {{ bot.displayName }}
                    </h3>
                    <p v-if="bot.alias && bot.originalTitle && bot.originalTitle !== bot.displayName" class="text-[11px] text-studio-muted/80 truncate">
                      原名：{{ bot.originalTitle }}
                    </p>
                    <p class="text-[11px] text-studio-muted truncate">
                      {{ bot.serverName }}<template v-if="session?.modelLabel || bot.modelLabel"> · {{ session?.modelLabel || bot.modelLabel }}</template><template v-if="!bot.online"> · 已离线</template><template v-else-if="bot.isJoined && !bot.canSend"> · 只读</template>
                    </p>
                  </div>
                </div>
              </div>

              <div v-if="session?.cwd || bot.cwd" :title="session?.cwd || bot.cwd" class="font-mono text-[11px] text-studio-accent/85 truncate bg-studio-bg/50 px-2 py-1 rounded-md border border-studio-border/50">
                {{ session?.cwd || bot.cwd }}
              </div>

              <div class="flex items-start justify-between gap-2.5 min-w-0">
                <p class="min-w-0 flex-1 text-xs text-studio-muted leading-relaxed line-clamp-2">
                  {{ recentCardPreviewText(bot, session) }}
                </p>
                <span
                  v-if="cardPreviewTime(session ?? { lastMessageAt: bot.lastMessageAt, updatedAt: bot.updatedAt }, bot.openedAt)"
                  class="shrink-0 whitespace-nowrap font-mono text-[11px] text-studio-muted/80 leading-relaxed"
                  :title="formatUpdatedAt(cardPreviewTimestamp(session ?? { lastMessageAt: bot.lastMessageAt, updatedAt: bot.updatedAt }, bot.openedAt))"
                >
                  {{ cardPreviewTime(session ?? { lastMessageAt: bot.lastMessageAt, updatedAt: bot.updatedAt }, bot.openedAt) }}
                </span>
              </div>
            </div>

            <div class="flex items-center justify-between gap-2 pt-3 border-t border-studio-border/60">
              <span
                class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                :class="badgeClass(bot.statusCategory)"
              >
                <StatusDot :status="bot.statusCategory" />
                <span>{{ statusText(bot.statusCategory) }}</span>
              </span>
              <span class="inline-flex items-center gap-1 text-xs font-medium text-studio-accent shrink-0">
                <span>进入对话</span>
                <span aria-hidden="true" class="material-symbols-outlined text-[14px] transition-transform duration-150 group-hover:translate-x-1">arrow_forward</span>
              </span>
            </div>
          </div>

          <div data-mais-bot-session-menu class="absolute right-3 top-3 shrink-0"
            @click.stop @keydown.enter.stop @keydown.space.stop
            @keydown.esc.stop="closeSessionMenu(true)"
            @focusout="($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) || closeSessionMenu()">
            <button
              type="button"
              aria-label="更多操作"
              title="更多操作"
              :aria-expanded="sessionMenu === `recent::${bot.key}`"
              class="w-7 h-7 max-md:min-h-9 max-md:min-w-9 rounded-lg inline-flex items-center justify-center text-studio-muted hover:text-studio-ink hover:bg-studio-bg/60 transition-colors"
              @click="toggleSessionMenu(`recent::${bot.key}`, $event)"
            >
              <span aria-hidden="true" class="material-symbols-outlined">more_horiz</span>
            </button>
            <div v-if="sessionMenu === `recent::${bot.key}`" class="studio-dropdown-panel absolute right-0 top-full z-30 mt-1 min-w-44 p-1">
              <button
                type="button"
                class="mobile-tap flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-accent-soft"
                :disabled="Boolean(membershipPending)"
                @click="toggleBotMembership(bot)"
              >
                <span class="inline-flex items-center gap-2">
                  <BotIcon
                    :size="19"
                    :shape="bot.botShape"
                    :color="bot.botColor"
                    :class="!bot.botColor ? 'text-studio-accent' : undefined"
                  />
                  <span>{{ membershipPending === bot.key ? '处理中…' : joinedSessionKeys.has(bot.key) ? '从 Mais Bot 移除' : '加入到 Mais Bot' }}</span>
                </span>
              </button>
              <button
                type="button"
                class="mobile-tap flex w-full items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-accent-soft"
                @click="removeRecentBotCard(bot.key)"
              >
                <span aria-hidden="true" class="material-symbols-outlined text-[16px] text-studio-muted">close</span>
                <span>从最近移除</span>
              </button>
            </div>
          </div>
        </article>
      </div>
    </div>

    <!-- Joined Mais Bot Session Cards -->
    <div
      v-if="joinedBotCards.length > 0"
      aria-label="已加入 Mais Bot 的会话"
      class="relative z-10 mx-auto flex w-full max-w-5xl flex-col gap-3"
    >
      <div class="w-full flex items-center justify-between gap-2 px-3 py-2 md:px-4 rounded-xl border border-studio-border/80 bg-studio-panel/75 hover:border-studio-accent/45 transition-colors">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-2 text-left rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
          :aria-expanded="joinedBotsExpanded"
          @click="joinedBotsExpanded = !joinedBotsExpanded"
        >
          <span
            aria-hidden="true"
            class="material-symbols-outlined text-studio-muted transition-transform duration-150 shrink-0"
            :class="!joinedBotsExpanded ? '-rotate-90' : ''"
          >
            expand_more
          </span>
          <span class="material-symbols-outlined text-studio-accent ui-icon-sm shrink-0">smart_toy</span>
          <span class="text-xs font-medium text-studio-ink truncate">已加入 Mais Bot 的会话</span>
          <span class="font-mono text-[11px] text-studio-muted px-2 py-0.5 rounded-full bg-studio-bg/60 border border-studio-border/60 shrink-0">
            {{ joinedBotCards.length }}
          </span>
        </button>
      </div>

      <div v-if="joinedBotsExpanded" ref="joinedGridEl" class="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,15.5rem),1fr))] md:gap-5">
        <article
          v-for="{ bot, session } in joinedBotCards"
          :key="`joined::${bot.key}`"
          :data-joined-session-key="bot.key"
          :class="sessionMenu === `joined::${bot.key}` ? 'relative z-20' : undefined"
          class="relative agent-liquid-glass rounded-2xl p-4 md:p-5 min-w-0 flex flex-col"
        >
          <div
            role="button"
            tabindex="0"
            class="group flex flex-1 flex-col justify-between gap-4 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
            @click="openBotCard({
              serverId: bot.serverId,
              sessionId: bot.sessionId,
              title: session?.title ?? bot.originalTitle,
              serverName: session?.serverName ?? bot.serverName,
              modelLabel: session?.modelLabel,
              cwd: session?.cwd,
              summaryText: session?.summaryText,
              lastMessageText: session?.lastMessageText,
              lastMessageAt: session?.lastMessageAt,
              updatedAt: session?.updatedAt ?? bot.updatedAt,
            })"
            @keydown.enter.prevent="openBotCard({
              serverId: bot.serverId,
              sessionId: bot.sessionId,
              title: session?.title ?? bot.originalTitle,
              serverName: session?.serverName ?? bot.serverName,
              modelLabel: session?.modelLabel,
              cwd: session?.cwd,
              summaryText: session?.summaryText,
              lastMessageText: session?.lastMessageText,
              lastMessageAt: session?.lastMessageAt,
              updatedAt: session?.updatedAt ?? bot.updatedAt,
            })"
            @keydown.space.prevent="openBotCard({
              serverId: bot.serverId,
              sessionId: bot.sessionId,
              title: session?.title ?? bot.originalTitle,
              serverName: session?.serverName ?? bot.serverName,
              modelLabel: session?.modelLabel,
              cwd: session?.cwd,
              summaryText: session?.summaryText,
              lastMessageText: session?.lastMessageText,
              lastMessageAt: session?.lastMessageAt,
              updatedAt: session?.updatedAt ?? bot.updatedAt,
            })"
          >
            <div class="flex flex-col gap-3">
              <div class="flex items-start justify-between gap-2 pr-8">
                <div class="flex items-center gap-3 min-w-0">
                  <div
                    class="w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 transition-all"
                    :class="effectiveBotColor(bot.botColor, bot.online) || (bot.botShape && bot.botShape !== 'bot')
                      ? 'group-hover:scale-105'
                      : 'bg-studio-accent-soft text-studio-accent border-studio-accent/20 group-hover:bg-studio-accent group-hover:text-studio-on-accent'"
                    :style="nodeAvatarBoxStyle(effectiveBotColor(bot.botColor, bot.online)) ?? (bot.botShape && bot.botShape !== 'bot' ? {
                      backgroundColor: 'var(--color-studio-accent-soft)',
                      borderColor: 'color-mix(in srgb, var(--color-studio-accent) 24%, transparent)',
                      color: 'var(--color-studio-accent)',
                    } : undefined)"
                  >
                    <BotIcon
                      :size="22"
                      :status="bot.online ? bot.statusCategory : 'idle'"
                      :shape="bot.botShape"
                      :color="effectiveBotColor(bot.botColor, bot.online)"
                    />
                  </div>
                  <div v-if="renamingBotKey === bot.key" class="min-w-0 flex-1 space-y-1.5" @click.stop>
                    <input
                      v-model="renameBotDraft"
                      type="text"
                      maxlength="128"
                      :disabled="renameBotPending"
                      :placeholder="bot.originalTitle || '输入 Bot 名称'"
                      aria-label="Bot 名称"
                      class="w-full rounded-lg border border-studio-border bg-studio-bg px-2.5 py-1 text-xs text-studio-ink outline-none focus:border-studio-accent"
                      @keydown.enter.prevent="submitRenameJoinedBot(bot, false)"
                      @keydown.esc.prevent="cancelRenameJoinedBot"
                    />
                    <div class="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        class="rounded-md bg-studio-accent px-2 py-0.5 text-[11px] font-medium text-studio-on-accent disabled:opacity-60"
                        :disabled="renameBotPending"
                        @click="submitRenameJoinedBot(bot, false)"
                      >{{ renameBotPending ? '保存中…' : '保存' }}</button>
                      <button
                        v-if="bot.alias"
                        type="button"
                        class="rounded-md border border-studio-border px-2 py-0.5 text-[11px] text-studio-muted hover:text-studio-ink disabled:opacity-60"
                        :disabled="renameBotPending"
                        @click="submitRenameJoinedBot(bot, true)"
                      >恢复原名</button>
                      <button
                        type="button"
                        class="rounded-md border border-studio-border px-2 py-0.5 text-[11px] text-studio-muted hover:text-studio-ink disabled:opacity-60"
                        :disabled="renameBotPending"
                        @click="cancelRenameJoinedBot"
                      >取消</button>
                    </div>
                  </div>
                  <div v-else class="min-w-0">
                    <h3 class="text-sm font-semibold text-studio-ink truncate">
                      {{ bot.displayName }}
                    </h3>
                    <p v-if="bot.alias && bot.originalTitle && bot.originalTitle !== bot.displayName" class="text-[11px] text-studio-muted/80 truncate">
                      原名：{{ bot.originalTitle }}
                    </p>
                    <p class="text-[11px] text-studio-muted truncate">
                      {{ bot.serverName }}<template v-if="session?.modelLabel"> · {{ session.modelLabel }}</template><template v-if="!bot.online"> · 已离线</template><template v-else-if="!bot.canSend"> · 只读</template>
                    </p>
                  </div>
                </div>
              </div>

              <div v-if="session?.cwd" :title="session.cwd" class="font-mono text-[11px] text-studio-accent/85 truncate bg-studio-bg/50 px-2 py-1 rounded-md border border-studio-border/50">
                {{ session.cwd }}
              </div>

              <div class="flex items-start justify-between gap-2.5 min-w-0">
                <p class="min-w-0 flex-1 text-xs text-studio-muted leading-relaxed line-clamp-2">
                  {{ cardPreviewText(session, bot.online, session?.key) }}
                </p>
                <span
                  v-if="cardPreviewTime(session, bot.updatedAt)"
                  class="shrink-0 whitespace-nowrap font-mono text-[11px] text-studio-muted/80 leading-relaxed"
                  :title="formatUpdatedAt(cardPreviewTimestamp(session, bot.updatedAt))"
                >
                  {{ cardPreviewTime(session, bot.updatedAt) }}
                </span>
              </div>
            </div>

            <div class="flex items-center justify-between gap-2 pt-3 border-t border-studio-border/60">
              <span
                class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                :class="badgeClass(bot.statusCategory)"
              >
                <StatusDot :status="bot.statusCategory" />
                <span>{{ statusText(bot.statusCategory) }}</span>
              </span>
              <span class="inline-flex items-center gap-1 text-xs font-medium text-studio-accent shrink-0">
                <span>进入对话</span>
                <span aria-hidden="true" class="material-symbols-outlined text-[14px] transition-transform duration-150 group-hover:translate-x-1">arrow_forward</span>
              </span>
            </div>
          </div>

          <div data-mais-bot-session-menu class="absolute right-3 top-3 shrink-0"
            @click.stop @keydown.enter.stop @keydown.space.stop
            @keydown.esc.stop="closeSessionMenu(true)"
            @focusout="($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) || closeSessionMenu()">
            <button
              type="button"
              aria-label="更多操作"
              title="更多操作"
              :aria-expanded="sessionMenu === `joined::${bot.key}`"
              class="w-7 h-7 max-md:min-h-9 max-md:min-w-9 rounded-lg inline-flex items-center justify-center text-studio-muted hover:text-studio-ink hover:bg-studio-bg/60 transition-colors"
              @click="toggleSessionMenu(`joined::${bot.key}`, $event)"
            >
              <span aria-hidden="true" class="material-symbols-outlined">more_horiz</span>
            </button>
            <div v-if="sessionMenu === `joined::${bot.key}`" class="studio-dropdown-panel absolute right-0 top-full z-30 mt-1 min-w-44 p-1">
              <button
                v-if="bot.source === 'web'"
                type="button"
                class="mobile-tap flex w-full items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-accent-soft"
                :disabled="renameBotPending"
                @click="startRenameJoinedBot(bot)"
              >
                <span aria-hidden="true" class="material-symbols-outlined text-[16px] text-studio-accent">edit</span>
                <span>重命名 Bot</span>
              </button>
              <button
                type="button"
                class="mobile-tap flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-accent-soft"
                :disabled="Boolean(membershipPending)"
                @click="toggleBotMembership(bot)"
              >
                <span class="inline-flex items-center gap-2">
                  <BotIcon
                    :size="19"
                    :shape="bot.botShape"
                    :color="bot.botColor"
                    :class="!bot.botColor ? 'text-studio-accent' : undefined"
                  />
                  <span>{{ membershipPending === bot.key ? '处理中…' : '从 Mais Bot 移除' }}</span>
                </span>
              </button>
            </div>
          </div>
        </article>
      </div>
    </div>

    <!-- Server-Grouped Session Cards -->
    <div
      class="relative z-10 w-full max-w-5xl mx-auto"
      :class="serverGroups.length === 0 ? 'my-auto' : 'pb-6'"
    >
      <div
        v-if="serverGroups.length === 0"
        class="agent-liquid-glass-static rounded-2xl p-10 text-center flex flex-col items-center gap-3"
      >
        <p v-if="store.nodesLoading" role="status" class="flex items-center gap-2 text-sm text-studio-muted">
          <span aria-hidden="true" class="material-symbols-outlined motion-safe:animate-spin">progress_activity</span>
          正在加载服务器…
        </p>
        <p v-else-if="store.connectionError" role="alert" class="text-sm text-rose-300">{{ store.connectionError }}</p>
        <template v-else>
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-lg text-studio-accent">hub</span>
          <p class="text-sm font-medium text-studio-ink">{{ store.nodes.length === 0 ? '暂无已接入的服务器' : '没有匹配的已加载会话' }}</p>
          <p v-if="store.nodes.length > 0" class="text-xs text-studio-muted">清除筛选后，可展开服务器加载会话</p>
        </template>
      </div>

      <div v-else ref="gridEl" class="flex flex-col gap-5">
        <div
          v-for="group in serverGroups"
          :key="group.serverId"
          class="flex flex-col gap-3"
        >
          <div
            class="w-full flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2 md:flex-nowrap md:px-4 rounded-xl border border-studio-border/80 bg-studio-panel/75 hover:border-studio-accent/45 transition-colors"
          >
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-2.5 text-left max-md:w-full rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
              :aria-expanded="!isCollapsed(group.serverId)"
              @click="toggleServerGroup(group.serverId)"
            >
              <span
                class="material-symbols-outlined text-studio-muted transition-transform duration-150 shrink-0"
                :class="isCollapsed(group.serverId) ? '-rotate-90' : ''"
              >
                expand_more
              </span>
              <span
                class="w-2 h-2 rounded-full shrink-0"
                :class="nodeStatusDotClass(group.nodeStatus)"
              />
              <span
                class="w-6 h-6 rounded-lg border flex items-center justify-center shrink-0"
                :class="!group.botColor ? 'bg-studio-accent-soft text-studio-accent border-studio-accent/25' : undefined"
                :style="nodeAvatarBoxStyle(group.botColor)"
              >
                <BotIcon :size="16" :shape="group.botShape" :color="group.botColor" />
              </span>
              <span class="text-sm font-semibold text-studio-ink truncate">
                {{ group.serverName }}
              </span>
              <span
                class="text-[10px] px-1.5 py-0.5 rounded border shrink-0"
                :class="nodeStatusBadgeClass(group.nodeStatus)"
              >
                {{ nodeStatusLabel(group.nodeStatus) }}
              </span>
              <span v-if="group.nodeStatus === 'online' && group.rttMs !== undefined" class="font-mono text-[10px] text-studio-muted shrink-0">
                {{ group.rttMs }}ms
              </span>
            </button>

            <div class="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] md:shrink-0 md:gap-2">
              <span
                v-if="group.runningCount > 0"
                class="px-2 py-0.5 rounded-full bg-studio-accent-soft text-studio-accent border border-studio-accent/30"
              >
                {{ group.runningCount }} 运行中
              </span>
              <span
                v-if="group.pendingCount > 0"
                class="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/25"
              >
                {{ group.pendingCount }} 待确认
              </span>
              <span
                v-if="group.errorCount > 0"
                class="px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-300 border border-rose-500/25"
              >
                {{ group.errorCount }} 需处理
              </span>
              <span
                v-if="group.sessionListStatus === 'loaded'"
                class="font-mono text-studio-muted px-2 py-0.5 rounded-full bg-studio-bg/70 border border-studio-border/60"
              >
                {{ group.groups.length }} 组 · {{ group.sessionCount }} 个会话
              </span>
              <button
                type="button"
                class="mobile-tap inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-studio-accent text-studio-on-accent text-[11px] font-semibold hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity cursor-pointer shrink-0"
                :disabled="group.nodeStatus !== 'online' || Boolean(startingServerId)"
                :title="group.nodeStatus !== 'online' ? '节点离线，暂无法开启新对话' : `在 ${group.serverName} 开启新对话`"
                :aria-label="`开启新对话 · ${group.serverName}`"
                :data-node-new-session="group.serverId"
                @click.stop="startConversation(group)"
              >
                <span
                  aria-hidden="true"
                  class="material-symbols-outlined text-[14px]"
                  :class="startingServerId === group.serverId ? 'animate-spin' : ''"
                >
                  {{ startingServerId === group.serverId ? 'progress_activity' : 'chat_add_on' }}
                </span>
                <span>{{ startingServerId === group.serverId ? '开启中…' : '开启新对话' }}</span>
              </button>
              <span
                v-if="startError?.serverId === group.serverId"
                role="alert"
                class="w-full text-[11px] text-rose-300 truncate"
              >
                {{ startError.message }}
              </span>
            </div>
          </div>

          <div
            v-if="!isCollapsed(group.serverId)"
            class="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,15.5rem),1fr))] md:gap-5"
            :class="group.groups.some(item => isTitleGroupExpanded(item.key)) ? 'items-start' : 'items-stretch'"
          >
            <div v-if="group.sessionListStatus === 'loading'" role="status" class="col-span-full flex items-center gap-2 px-4 py-3 text-xs text-studio-muted">
              <span aria-hidden="true" class="material-symbols-outlined motion-safe:animate-spin">progress_activity</span>
              正在加载会话…
            </div>
            <div
              v-else-if="group.nodeStatus === 'online' && group.sessionListStatus !== 'loaded'"
              class="col-span-full flex items-center gap-3 px-4 py-3 text-xs text-studio-muted"
            >
              <span v-if="group.sessionListStatus === 'error'" role="alert" class="text-rose-300">读取会话失败：{{ group.sessionListError }}</span>
              <button type="button" class="mobile-tap rounded-lg border border-studio-border px-3 py-1 text-studio-accent" @click="store.loadServerSessions(group.serverId)">
                {{ group.sessionListStatus === 'error' ? '重试' : '加载会话' }}
              </button>
            </div>
            <div
              v-else-if="group.groups.length === 0"
              class="col-span-full rounded-xl border border-dashed border-studio-border/75 bg-studio-panel/45 px-4 py-4 flex flex-wrap items-center justify-between gap-3 text-xs text-studio-muted"
            >
              <div class="flex flex-col gap-1 min-w-0">
                <span>
                  {{
                    group.nodeStatus === 'online'
                      ? (store.searchQuery.trim() || store.statusFilter !== 'all' ? '没有匹配的会话' : '暂无会话')
                      : group.nodeStatus === 'connecting'
                        ? '正在连接该服务…'
                        : '该服务当前已离线，暂无法拉取会话'
                  }}
                </span>
                <span
                  v-if="startError?.serverId === group.serverId || group.lastError"
                  class="font-mono text-[11px] text-rose-300/90 truncate"
                >
                  {{ startError?.serverId === group.serverId ? startError.message : group.lastError }}
                </span>
              </div>
              <button
                v-if="group.nodeStatus === 'online'"
                type="button"
                :disabled="Boolean(startingServerId)"
                class="mobile-tap inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90 disabled:opacity-60 transition-opacity shrink-0 cursor-pointer"
                @click="startConversation(group)"
              >
                <span
                  aria-hidden="true"
                  class="material-symbols-outlined text-[16px]"
                  :class="startingServerId === group.serverId ? 'animate-spin' : ''"
                >
                  {{ startingServerId === group.serverId ? 'progress_activity' : 'chat_add_on' }}
                </span>
                <span>{{ startingServerId === group.serverId ? '开启中…' : '开启新对话' }}</span>
              </button>
            </div>

            <article
              v-for="{ key, title, primary: session, sessions } in group.groups"
              :key="key"
              :data-session-key="session.key"
              :class="sessions.some(item => item.key === sessionMenu) ? 'relative z-20' : undefined"
              class="relative agent-liquid-glass rounded-2xl p-4 md:p-5 min-w-0 flex flex-col"
            >
              <div
                role="button"
                tabindex="0"
                class="group flex flex-1 flex-col justify-between gap-4 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
                @click="openBotCard({
                  serverId: session.serverId,
                  sessionId: session.sessionId,
                  title: session.title,
                  serverName: session.serverName,
                  modelLabel: session.modelLabel,
                  cwd: session.cwd,
                  summaryText: session.summaryText,
                  lastMessageText: session.lastMessageText,
                  lastMessageAt: session.lastMessageAt,
                  updatedAt: session.updatedAt,
                })"
                @keydown.enter.prevent="openBotCard({
                  serverId: session.serverId,
                  sessionId: session.sessionId,
                  title: session.title,
                  serverName: session.serverName,
                  modelLabel: session.modelLabel,
                  cwd: session.cwd,
                  summaryText: session.summaryText,
                  lastMessageText: session.lastMessageText,
                  lastMessageAt: session.lastMessageAt,
                  updatedAt: session.updatedAt,
                })"
                @keydown.space.prevent="openBotCard({
                  serverId: session.serverId,
                  sessionId: session.sessionId,
                  title: session.title,
                  serverName: session.serverName,
                  modelLabel: session.modelLabel,
                  cwd: session.cwd,
                  summaryText: session.summaryText,
                  lastMessageText: session.lastMessageText,
                  lastMessageAt: session.lastMessageAt,
                  updatedAt: session.updatedAt,
                })"
              >
                <div class="flex flex-col gap-3">
                  <div class="flex items-start justify-between gap-2 pr-8">
                    <div class="flex items-center gap-3 min-w-0">
                      <div
                        class="w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 transition-all"
                        :class="group.botColor || (group.botShape && group.botShape !== 'bot')
                          ? 'group-hover:scale-105'
                          : 'bg-studio-accent-soft text-studio-accent border-studio-accent/20 group-hover:bg-studio-accent group-hover:text-studio-on-accent'"
                        :style="nodeAvatarBoxStyle(group.botColor) ?? (group.botShape && group.botShape !== 'bot' ? {
                          backgroundColor: 'var(--color-studio-accent-soft)',
                          borderColor: 'color-mix(in srgb, var(--color-studio-accent) 24%, transparent)',
                          color: 'var(--color-studio-accent)',
                        } : undefined)"
                      >
                        <BotIcon
                          :size="22"
                          :status="session.statusCategory"
                          :shape="group.botShape"
                          :color="group.botColor"
                        />
                      </div>
                      <div class="min-w-0">
                        <h3 class="text-sm font-semibold text-studio-ink truncate">
                          {{ title }}
                        </h3>
                        <p class="text-[11px] text-studio-muted truncate">
                          {{ session.serverName }} · {{ session.modelLabel }}
                        </p>
                      </div>
                    </div>
                  </div>

                  <div v-if="session.cwd" :title="session.cwd" class="font-mono text-[11px] text-studio-accent/85 truncate bg-studio-bg/50 px-2 py-1 rounded-md border border-studio-border/50">
                    {{ session.cwd }}
                  </div>

                  <div class="flex items-start justify-between gap-2.5 min-w-0">
                    <p class="min-w-0 flex-1 text-xs text-studio-muted leading-relaxed line-clamp-2">
                      {{ cardPreviewText(session, group.nodeStatus === 'online', session.key) }}
                    </p>
                    <span
                      v-if="cardPreviewTime(session, session.updatedAt)"
                      class="shrink-0 whitespace-nowrap font-mono text-[11px] text-studio-muted/80 leading-relaxed"
                      :title="formatUpdatedAt(cardPreviewTimestamp(session, session.updatedAt))"
                    >
                      {{ cardPreviewTime(session, session.updatedAt) }}
                    </span>
                  </div>
                </div>

                <div class="flex items-center justify-between gap-2 pt-3 border-t border-studio-border/60">
                  <span
                    class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                    :class="badgeClass(session.statusCategory)"
                  >
                    <StatusDot :status="session.statusCategory" />
                    <span>{{ statusText(session.statusCategory) }}</span>
                  </span>
                  <span class="inline-flex items-center gap-1 text-xs font-medium text-studio-accent shrink-0">
                    <span>{{ sessions.length > 1 ? '进入最新会话' : '进入对话' }}</span>
                    <span aria-hidden="true" class="material-symbols-outlined text-[14px] transition-transform duration-150 group-hover:translate-x-1">arrow_forward</span>
                  </span>
                </div>
              </div>

              <div data-mais-bot-session-menu class="absolute right-3 top-3 shrink-0"
                @click.stop @keydown.enter.stop @keydown.space.stop
                @keydown.esc.stop="closeSessionMenu(true)"
                @focusout="($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) || closeSessionMenu()">
                <button
                  type="button"
                  aria-label="更多操作"
                  title="更多操作"
                  :aria-expanded="sessionMenu === session.key"
                  class="w-7 h-7 max-md:min-h-9 max-md:min-w-9 rounded-lg inline-flex items-center justify-center text-studio-muted hover:text-studio-ink hover:bg-studio-bg/60 transition-colors"
                  @click="toggleSessionMenu(session.key, $event)"
                >
                  <span aria-hidden="true" class="material-symbols-outlined">more_horiz</span>
                </button>
                <div v-if="sessionMenu === session.key" class="studio-dropdown-panel absolute right-0 top-full z-30 mt-1 min-w-44 p-1">
                  <button type="button" class="mobile-tap flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-accent-soft"
                    :disabled="Boolean(membershipPending)"
                    @click="toggleBotMembership(session)">
                    <span class="inline-flex items-center gap-2">
                      <BotIcon
                        :size="19"
                        :shape="group.botShape"
                        :color="group.botColor"
                        :class="!group.botColor ? 'text-studio-accent' : undefined"
                      />
                      <span>{{ membershipPending === session.key ? '处理中…' : joinedSessionKeys.has(session.key) ? '从 Mais Bot 移除' : '加入到 Mais Bot' }}</span>
                    </span>
                  </button>
                </div>
              </div>

              <template v-if="sessions.length > 1">
                <button
                  type="button"
                  class="mt-2 flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs text-studio-muted hover:bg-studio-panel hover:text-studio-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
                  :aria-expanded="isTitleGroupExpanded(key)"
                  :aria-label="`${isTitleGroupExpanded(key) ? '收起' : '展开'}「${title}」的其他会话`"
                  @click="toggleTitleGroup(key)"
                >
                  <span class="tabular-nums">{{ isTitleGroupExpanded(key) ? '收起' : '查看' }}其余 {{ sessions.length - 1 }} 个会话</span>
                  <span aria-hidden="true" class="material-symbols-outlined text-base" :class="isTitleGroupExpanded(key) ? 'rotate-180' : ''">expand_more</span>
                </button>
                <ul v-if="isTitleGroupExpanded(key)" class="rounded-md border border-studio-border/60">
                  <li v-for="item in sessions.slice(1)" :key="item.key" class="flex items-start border-b border-studio-border/60 pr-1 last:border-b-0">
                    <button
                      type="button"
                      class="flex min-h-11 min-w-0 flex-1 flex-col gap-1 px-2 py-2 text-left hover:bg-studio-panel focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-studio-accent"
                      :title="item.sessionId"
                      @click="openBotCard({
                        serverId: item.serverId,
                        sessionId: item.sessionId,
                        title: item.title,
                        serverName: item.serverName,
                        modelLabel: item.modelLabel,
                        cwd: item.cwd,
                        summaryText: item.summaryText,
                        lastMessageText: item.lastMessageText,
                        lastMessageAt: item.lastMessageAt,
                        updatedAt: item.updatedAt,
                      })"
                    >
                      <span class="flex w-full flex-wrap items-center justify-between gap-x-2 text-xs tabular-nums text-studio-ink">
                        <span>{{ formatUpdatedAt(item.updatedAt) }}</span>
                        <span class="inline-flex items-center gap-1 text-studio-muted"><StatusDot :status="item.statusCategory" />{{ statusText(item.statusCategory) }}</span>
                      </span>
                      <span class="flex w-full min-w-0 items-center gap-2 text-xs text-studio-muted">
                        <span class="min-w-0 flex-1 truncate">{{ cardPreviewText(item, group.nodeStatus === 'online', item.key) }}</span>
                        <span class="font-mono shrink-0">{{ item.sessionId.slice(-8) }}</span>
                      </span>
                    </button>
                      <div data-mais-bot-session-menu class="relative shrink-0 self-start"
                        @click.stop @keydown.enter.stop @keydown.space.stop
                        @keydown.esc.stop="closeSessionMenu(true)"
                        @focusout="($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node | null) || closeSessionMenu()">
                        <button
                          type="button"
                          aria-label="更多操作"
                          title="更多操作"
                          :aria-expanded="sessionMenu === item.key"
                          class="w-7 h-7 max-md:min-h-9 max-md:min-w-9 rounded-lg inline-flex items-center justify-center text-studio-muted hover:text-studio-ink hover:bg-studio-bg/60 transition-colors"
                          @click="toggleSessionMenu(item.key, $event)"
                        >
                          <span aria-hidden="true" class="material-symbols-outlined">more_horiz</span>
                        </button>
                        <div v-if="sessionMenu === item.key" class="studio-dropdown-panel absolute right-0 top-full z-30 mt-1 min-w-44 p-1">
                          <button type="button" class="mobile-tap flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-left text-xs text-studio-ink hover:bg-studio-accent-soft"
                            :disabled="Boolean(membershipPending)"
                            @click="toggleBotMembership(item)">
                            <span class="inline-flex items-center gap-2">
                              <BotIcon
                                :size="19"
                                :shape="group.botShape"
                                :color="group.botColor"
                                :class="!group.botColor ? 'text-studio-accent' : undefined"
                              />
                              <span>{{ membershipPending === item.key ? '处理中…' : joinedSessionKeys.has(item.key) ? '从 Mais Bot 移除' : '加入到 Mais Bot' }}</span>
                            </span>
                          </button>
                        </div>
                      </div>
                  </li>
                </ul>
              </template>
            </article>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
