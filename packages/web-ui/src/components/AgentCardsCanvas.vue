<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { NodeStatus } from '@dsh-hub/protocol'
import { useHubStore } from '../stores/hubStore.js'
import type { SessionStatusCategory } from '../types.js'
import type { SessionTitleGroup } from '../utils/sessionGroups.js'
import StatusDot from './StatusDot.vue'

const props = defineProps<{
  anchorEl: HTMLElement | null
}>()

const store = useHubStore()
const searchOpen = ref(Boolean(store.searchQuery))
const searchButton = ref<HTMLButtonElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const containerEl = ref<HTMLElement | null>(null)
const gridEl = ref<HTMLElement | null>(null)
const svgWidth = ref(0)
const svgHeight = ref(0)
const originY = ref(200)
const collapsedServers = ref<Set<string>>(new Set())
const expandedTitleGroups = ref<Set<string>>(new Set())

interface ServerSessionGroup {
  readonly serverId: string
  readonly serverName: string
  readonly nodeStatus: NodeStatus
  readonly trusted: boolean
  readonly groups: SessionTitleGroup[]
  readonly sessionCount: number
  readonly runningCount: number
  readonly pendingCount: number
  readonly errorCount: number
}

const serverGroups = computed<ServerSessionGroup[]>(() => {
  const byServer = new Map<string, SessionTitleGroup[]>()
  for (const group of store.filteredSessionGroups) {
    const list = byServer.get(group.serverId)
    if (list) list.push(group)
    else byServer.set(group.serverId, [group])
  }

  const nodeMap = new Map(store.nodes.map(n => [n.serverId, n]))
  const result: ServerSessionGroup[] = []
  for (const [serverId, titleGroups] of byServer.entries()) {
    const node = nodeMap.get(serverId)
    const sessions = titleGroups.flatMap(group => group.sessions)
    result.push({
      serverId,
      serverName: node?.displayName || titleGroups[0]?.serverName || serverId,
      nodeStatus: node?.status ?? 'offline',
      trusted: Boolean(node?.trust?.trusted),
      groups: titleGroups,
      sessionCount: sessions.length,
      runningCount: sessions.filter(s => s.statusCategory === 'running').length,
      pendingCount: sessions.filter(s => s.statusCategory === 'pending').length,
      errorCount: sessions.filter(s => s.statusCategory === 'error').length,
    })
  }
  return result
})

const allCollapsed = computed(() =>
  serverGroups.value.length > 0 && serverGroups.value.every(g => collapsedServers.value.has(g.serverId)),
)

function isCollapsed(serverId: string): boolean {
  return collapsedServers.value.has(serverId)
}

function toggleServerGroup(serverId: string): void {
  const next = new Set(collapsedServers.value)
  if (next.has(serverId)) next.delete(serverId)
  else next.add(serverId)
  collapsedServers.value = next
}

function toggleAllGroups(): void {
  if (allCollapsed.value) {
    collapsedServers.value = new Set()
  } else {
    collapsedServers.value = new Set(serverGroups.value.map(g => g.serverId))
  }
}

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
  if (!container || !grid) {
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

  const cards = grid.querySelectorAll<HTMLElement>('[data-session-key]')
  const cardSessions = new Map(store.filteredSessionGroups.map(group => [group.primary.key, group.primary]))
  const nextCurves: CurveSpec[] = []
  cards.forEach((card, idx) => {
    const session = cardSessions.get(card.dataset.sessionKey ?? '')
    if (!session) return

    const rect = card.getBoundingClientRect()
    const endX = rect.left - containerRect.left + scrollLeft
    const endY = rect.top - containerRect.top + scrollTop + rect.height / 2
    const cp1X = endX * 0.42
    const cp2X = endX * 0.58
    const d = `M 0 ${originY.value} C ${cp1X} ${originY.value}, ${cp2X} ${endY}, ${endX} ${endY}`
    nextCurves.push({
      id: `conn-${idx}`,
      d,
      status: session.statusCategory,
      delay: `${(idx * 0.35).toFixed(2)}s`,
    })
  })
  curves.value = nextCurves
}

let resizeObserver: ResizeObserver | undefined

onMounted(() => {
  void nextTick(() => requestAnimationFrame(drawConnections))
  window.addEventListener('resize', drawConnections)
  if (containerEl.value) {
    resizeObserver = new ResizeObserver(() => requestAnimationFrame(drawConnections))
    resizeObserver.observe(containerEl.value)
  }
})

onUnmounted(() => {
  window.removeEventListener('resize', drawConnections)
  resizeObserver?.disconnect()
})

watch(
  () => [
    serverGroups.value,
    searchOpen.value,
    collapsedServers.value,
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
    class="relative flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-3 py-4 md:gap-6 md:px-6 md:py-6 lg:px-12 lg:py-8 mobile-safe-bottom"
    @scroll="drawConnections"
  >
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
    <div class="relative z-10 mx-auto grid w-full max-w-5xl shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 md:grid-cols-[auto_minmax(0,1fr)_auto] md:gap-4">
      <h2 class="col-start-1 row-start-1 inline-flex min-h-7 items-center whitespace-nowrap text-lg leading-none font-semibold text-studio-ink">所有会话</h2>

      <div class="col-start-2 row-start-1 flex items-center justify-self-end gap-2 md:col-start-3">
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
          <svg aria-hidden="true" class="size-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m16 16 4 4" />
          </svg>
        </button>
        <button
          v-if="serverGroups.length > 0"
          type="button"
          class="inline-flex h-7 max-md:min-h-9 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-studio-border bg-studio-panel/70 px-3 text-xs font-medium leading-none text-studio-muted transition-colors hover:border-studio-accent/45 hover:text-studio-ink"
          @click="toggleAllGroups"
        >
          <span
            aria-hidden="true"
            class="material-symbols-outlined text-base transition-transform duration-150"
            :class="allCollapsed ? '-rotate-90' : ''"
          >
            expand_more
          </span>
          <span>{{ allCollapsed ? '展开服务器' : '收起服务器' }}</span>
        </button>
      </div>

      <input
        v-show="searchOpen"
        id="session-canvas-search"
        ref="searchInput"
        v-model="store.searchQuery"
        type="text"
        enterkeyhint="search"
        placeholder="过滤标题 / 目录 / 服务器..."
        aria-label="过滤会话"
        class="mobile-tap col-span-2 row-start-2 w-full rounded-full border border-studio-border aurora-surface px-3 py-1 text-base text-studio-ink placeholder:text-studio-muted focus:border-studio-accent focus:outline-none md:col-span-3 md:text-sm"
        @keydown.esc.stop.prevent="closeSearch"
      />

      <div
        class="col-span-2 flex min-w-0 flex-wrap items-center gap-2 md:col-start-2 md:col-end-3 md:row-start-1 md:justify-end"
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

    <!-- Server-Grouped Session Cards -->
    <div
      class="relative z-10 w-full max-w-5xl mx-auto"
      :class="serverGroups.length === 0 ? 'my-auto' : 'pb-6'"
    >
      <div
        v-if="serverGroups.length === 0"
        class="agent-liquid-glass-static rounded-2xl p-10 text-center flex flex-col items-center gap-3"
      >
        <span class="material-symbols-outlined text-[32px] text-studio-accent">hub</span>
        <p class="text-sm font-medium text-studio-ink">暂无会话</p>
        <p class="text-xs text-studio-muted">点击右上角“新建会话”开始</p>
      </div>

      <div v-else ref="gridEl" class="flex flex-col gap-5">
        <div
          v-for="group in serverGroups"
          :key="group.serverId"
          class="flex flex-col gap-3"
        >
          <button
            type="button"
            class="w-full flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2.5 md:flex-nowrap md:px-4 rounded-xl border border-studio-border/80 bg-studio-panel/75 hover:border-studio-accent/45 transition-colors text-left"
            :aria-expanded="!isCollapsed(group.serverId)"
            @click="toggleServerGroup(group.serverId)"
          >
            <div class="flex items-center gap-2.5 min-w-0 max-md:w-full">
              <span
                class="material-symbols-outlined text-[18px] text-studio-muted transition-transform duration-150 shrink-0"
                :class="isCollapsed(group.serverId) ? '-rotate-90' : ''"
              >
                expand_more
              </span>
              <span
                class="w-2 h-2 rounded-full shrink-0"
                :class="group.nodeStatus === 'online'
                  ? 'bg-studio-accent'
                  : group.nodeStatus === 'connecting'
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-rose-400'"
              />
              <span class="text-sm font-semibold text-studio-ink truncate">
                {{ group.serverName }}
              </span>
              <span
                class="text-[10px] px-1.5 py-0.5 rounded border shrink-0"
                :class="group.nodeStatus === 'online'
                  ? 'bg-studio-accent-soft text-studio-accent border-studio-accent/35'
                  : group.nodeStatus === 'connecting'
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    : 'bg-rose-500/15 text-rose-300 border-rose-500/30'"
              >
                {{ group.nodeStatus === 'online' ? '已连接' : group.nodeStatus === 'connecting' ? '连接中' : '已离线' }}
              </span>
            </div>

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
              <span class="font-mono text-studio-muted px-2 py-0.5 rounded-full bg-studio-bg/70 border border-studio-border/60">
                {{ group.groups.length }} 组 · {{ group.sessionCount }} 个会话
              </span>
            </div>
          </button>

          <div
            v-if="!isCollapsed(group.serverId)"
            class="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,15.5rem),1fr))] md:gap-5"
            :class="group.groups.some(item => isTitleGroupExpanded(item.key)) ? 'items-start' : 'items-stretch'"
          >
            <article
              v-for="{ key, title, primary: session, sessions } in group.groups"
              :key="key"
              :data-session-key="session.key"
              class="agent-liquid-glass rounded-2xl p-4 md:p-5 min-w-0 flex flex-col"
            >
              <div
                role="button"
                tabindex="0"
                class="group flex flex-1 flex-col justify-between gap-4 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/70"
                @click="store.openSession(session.serverId, session.sessionId)"
                @keydown.enter.prevent="store.openSession(session.serverId, session.sessionId)"
                @keydown.space.prevent="store.openSession(session.serverId, session.sessionId)"
              >
                <div class="flex flex-col gap-3">
                  <div class="flex items-start justify-between gap-2">
                    <div class="flex items-center gap-3 min-w-0">
                      <div class="w-9 h-9 rounded-xl bg-studio-accent-soft text-studio-accent border border-studio-accent/20 flex items-center justify-center shrink-0 group-hover:bg-studio-accent group-hover:text-studio-on-accent transition-colors">
                        <span aria-hidden="true" class="material-symbols-outlined text-[18px]">{{ session.icon }}</span>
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
                    <span
                      class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                      :class="badgeClass(session.statusCategory)"
                    >
                      <StatusDot :status="session.statusCategory" />
                      <span>{{ statusText(session.statusCategory) }}</span>
                    </span>
                  </div>

                  <div v-if="session.cwd" :title="session.cwd" class="font-mono text-[11px] text-studio-accent/85 truncate bg-studio-bg/50 px-2 py-1 rounded-md border border-studio-border/50">
                    {{ session.cwd }}
                  </div>

                  <p class="text-xs text-studio-muted leading-relaxed line-clamp-3">
                    {{ session.summaryText }}
                  </p>
                </div>

                <div class="flex items-center justify-between gap-2 pt-3 border-t border-studio-border/60">
                  <span class="font-mono text-[11px] text-studio-muted tabular-nums truncate">
                    {{ session.stepLabel }}
                  </span>
                  <span class="inline-flex items-center gap-1 text-xs font-medium text-studio-accent shrink-0">
                    <span>{{ sessions.length > 1 ? '进入最新会话' : '进入对话' }}</span>
                    <span aria-hidden="true" class="material-symbols-outlined text-[14px] transition-transform duration-150 group-hover:translate-x-1">arrow_forward</span>
                  </span>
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
                <ul v-if="isTitleGroupExpanded(key)" class="max-h-60 overflow-y-auto rounded-md border border-studio-border/60">
                  <li v-for="item in sessions.slice(1)" :key="item.key" class="border-b border-studio-border/60 last:border-b-0">
                    <button
                      type="button"
                      class="flex min-h-11 w-full flex-col gap-1 px-2 py-2 text-left hover:bg-studio-panel focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-studio-accent"
                      :title="item.sessionId"
                      @click="store.openSession(item.serverId, item.sessionId)"
                    >
                      <span class="flex w-full flex-wrap items-center justify-between gap-x-2 text-xs tabular-nums text-studio-ink">
                        <span>{{ formatUpdatedAt(item.updatedAt) }}</span>
                        <span class="inline-flex items-center gap-1 text-studio-muted"><StatusDot :status="item.statusCategory" />{{ statusText(item.statusCategory) }}</span>
                      </span>
                      <span class="flex w-full min-w-0 items-center gap-2 text-xs text-studio-muted">
                        <span class="min-w-0 flex-1 truncate">{{ item.summaryText }}</span>
                        <span class="font-mono shrink-0">{{ item.sessionId.slice(-8) }}</span>
                      </span>
                    </button>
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
