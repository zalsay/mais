<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { fetchMaisTodos, maisTodosEndpoint } from './api/maisTodos.js'
import AgentCardsCanvas from './components/AgentCardsCanvas.vue'
import AuthGateView from './components/AuthGateView.vue'
import BotWorkspaceView from './components/BotWorkspaceView.vue'
import LeftCoordinatorPanel from './components/LeftCoordinatorPanel.vue'
import MaisTodosView from './components/MaisTodosView.vue'
import MobileBottomNav, { type MobileTabId } from './components/MobileBottomNav.vue'
import NewSessionModal from './components/NewSessionModal.vue'
import OfflineNotice from './components/OfflineNotice.vue'
import PersonalCenterPage from './components/PersonalCenterPage.vue'
import SessionChatView from './components/SessionChatView.vue'
import TopHeader from './components/TopHeader.vue'
import { useHubStore } from './stores/hubStore.js'
import { getKeyboardViewportHeight, isEditableTarget, isMobileKeyboardVisible } from './utils/responsive.js'
import {
  loadMobileLastPage,
  matchesMobileLayout,
  saveMobileLastPage,
  type MobileLastPageState,
  type MobilePageTab,
} from './utils/mobileLastPage.js'

const store = useHubStore()
const leftPanelRef = ref<InstanceType<typeof LeftCoordinatorPanel> | null>(null)
const coordinatorOpen = ref(false)
const botRosterMobileOpen = ref(false)
const botDetailsMobileOpen = ref(false)
const initialMobilePage = matchesMobileLayout() ? loadMobileLastPage() : null
const personalCenterSubOpen = ref(false)
const isDesktop = ref(true)
const keyboardHeight = ref<number>()
const isKeyboardOpen = ref(false)
let baselineViewportHeight = 0
let coordinatorTrigger: HTMLElement | undefined
let desktopMedia: MediaQueryList | undefined
let viewport: VisualViewport | null = null

const showNewSession = ref(false)
const newSessionServerId = ref<string | undefined>()
const showPersonalCenter = ref(false)
const viewMode = ref<'todos' | 'bot' | 'workspace'>('bot')
if (initialMobilePage) {
  if (initialMobilePage.tab === 'account') {
    showPersonalCenter.value = true
    personalCenterSubOpen.value = initialMobilePage.subOpen
  } else {
    viewMode.value = initialMobilePage.tab
  }
}
const todoCount = ref(0)
let todoCountAbort: AbortController | undefined

async function refreshTodoCount(): Promise<void> {
  const endpoint = maisTodosEndpoint(store.hubBaseUrl)
  if (!endpoint || store.authRequiresLogin || !store.currentUser) {
    todoCountAbort?.abort()
    todoCountAbort = undefined
    todoCount.value = 0
    return
  }
  todoCountAbort?.abort()
  const ctrl = todoCountAbort = new AbortController()
  try {
    const list = await fetchMaisTodos(endpoint, AbortSignal.any([ctrl.signal, AbortSignal.timeout(10_000)]))
    if (todoCountAbort === ctrl) todoCount.value = list.length
  } catch {
    // Badge count refresh is best-effort outside the Todos view.
  } finally {
    if (todoCountAbort === ctrl) todoCountAbort = undefined
  }
}

watch(
  () => [store.hubConnected, store.authRequiresLogin, store.currentUser?.username, store.hubBaseUrl],
  () => { void refreshTodoCount() },
  { immediate: true },
)

watch(
  () => [
    viewMode.value,
    store.hubConnected,
    store.nodes.filter(node => node.status === 'online').map(node => node.serverId).sort().join(','),
  ],
  ([mode, connected]) => {
    if (mode === 'workspace' && connected) store.scheduleAllSessionsRefresh(300)
  },
  { immediate: true },
)

const activeMobileTab = computed<MobileTabId>(() => {
  if (showPersonalCenter.value) return 'account'
  return viewMode.value
})

const hasRunningBot = computed(() =>
  store.nativeChat.running
  || store.coordinatorBusy
  || Boolean(store.coordinatorActiveId)
  || store.sessions.some(s => s.running || Boolean(s.pendingApproval) || Boolean(s.pendingQuestion)),
)

const showMobileBottomNav = computed(() => {
  if (isDesktop.value || store.authRequiresLogin || isKeyboardOpen.value) return false
  if (showNewSession.value || coordinatorOpen.value) return false
  if (botRosterMobileOpen.value || botDetailsMobileOpen.value) return false
  if (showPersonalCenter.value && personalCenterSubOpen.value) return false
  if (!showPersonalCenter.value && viewMode.value === 'workspace' && store.activeSession) return false
  return true
})

function selectMobileTab(tab: MobileTabId): void {
  if (tab === 'account') {
    showPersonalCenter.value = true
    personalCenterSubOpen.value = false
    botRosterMobileOpen.value = false
    botDetailsMobileOpen.value = false
    return
  }
  showPersonalCenter.value = false
  personalCenterSubOpen.value = false
  setViewMode(tab)
}

function setViewMode(mode: 'todos' | 'bot' | 'workspace'): void {
  if (mode === viewMode.value) return
  viewMode.value = mode
  if (mode === 'workspace') {
    store.closeActiveSession()
  } else if (mode === 'bot' && store.hubConnected) {
    closeCoordinator(false)
    void store.refreshMaisBotSessions()
  } else if (mode === 'todos') {
    closeCoordinator(false)
  }
}

function openRawSessionFromBot(serverId: string, sessionId: string): void {
  viewMode.value = 'workspace'
  void store.openSession(serverId, sessionId)
}

function returnToGroupChat(): void {
  setViewMode('bot')
}

function openNewSession(serverId?: string): void {
  newSessionServerId.value = serverId
  showNewSession.value = true
}

function openCoordinator(trigger: HTMLElement): void {
  if (desktopMedia?.matches) return
  coordinatorTrigger = trigger
  coordinatorOpen.value = true
  void nextTick(() => leftPanelRef.value?.focusComposer())
}

function closeCoordinator(restoreFocus = true): void {
  const trigger = coordinatorTrigger
  coordinatorTrigger = undefined
  coordinatorOpen.value = false
  if (restoreFocus) void nextTick(() => trigger?.focus())
}

function openCoordinatorSession(): void {
  if (coordinatorOpen.value) closeCoordinator()
}

function syncViewport(): void {
  const desktop = desktopMedia?.matches ?? false
  const winHeight = window.innerHeight
  if (!desktop && (!baselineViewportHeight || winHeight > baselineViewportHeight)) {
    baselineViewportHeight = winHeight
  }
  const focused = isEditableTarget(typeof document !== 'undefined' ? document.activeElement : null)
  keyboardHeight.value = getKeyboardViewportHeight(desktop, winHeight, viewport)
  isKeyboardOpen.value = isMobileKeyboardVisible(desktop, baselineViewportHeight || winHeight, viewport, focused)
}

function onFocusChange(): void {
  window.setTimeout(syncViewport, 60)
}

function onBreakpointChange(): void {
  isDesktop.value = desktopMedia?.matches ?? true
  if (desktopMedia?.matches && coordinatorOpen.value) {
    closeCoordinator(false)
    void nextTick(() => leftPanelRef.value?.focusComposer())
  }
  if (desktopMedia?.matches && botRosterMobileOpen.value) {
    botRosterMobileOpen.value = false
  }
  syncViewport()
}

function persistMobileLastPage(): void {
  if (!matchesMobileLayout() || store.authRequiresLogin) return
  const tab: MobilePageTab = showPersonalCenter.value ? 'account' : viewMode.value
  const active = store.activeSession
  saveMobileLastPage({
    tab,
    groupId: store.groupChat?.activeGroupId ?? null,
    session: active ? { serverId: active.serverId, sessionId: active.sessionId } : null,
    subOpen: personalCenterSubOpen.value,
    username: store.currentUser?.username ?? null,
  })
}

function onVisibilityPersist(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') persistMobileLastPage()
}

async function applyInitialMobilePage(saved: MobileLastPageState): Promise<void> {
  if (saved.groupId) {
    store.groupChat.activeGroupId = saved.groupId
  } else if (store.groupChat.activeGroupId) {
    store.groupChat.closeGroup()
  }

  if (saved.tab === 'workspace' && saved.session) {
    await store.openSession(saved.session.serverId, saved.session.sessionId)
  }
}

async function connectAndRestoreInitialMobilePage(): Promise<void> {
  await store.connectHub()
  if (!initialMobilePage || isDesktop.value || store.authRequiresLogin) return

  if (store.currentUser && initialMobilePage.username !== (store.currentUser?.username ?? null)) {
    viewMode.value = 'bot'
    showPersonalCenter.value = false
    personalCenterSubOpen.value = false
    store.groupChat.closeGroup()
    return
  }
  if (!store.hubConnected) {
    const stop = watch(() => store.hubConnected, (connected) => {
      if (!connected) return
      stop()
      void applyInitialMobilePage(initialMobilePage)
    })
    return
  }
  await applyInitialMobilePage(initialMobilePage)
}

watch(() => store.authRequiresLogin, (required) => {
  if (required) {
    closeCoordinator(false)
    showPersonalCenter.value = false
    viewMode.value = 'bot'
  }
})

function handleKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && !e.defaultPrevented) {
    if (showPersonalCenter.value) {
      showPersonalCenter.value = false
    } else if (coordinatorOpen.value) {
      closeCoordinator()
    } else if (store.isDrawerOpen) {
      store.isDrawerOpen = false
    } else if (store.activeSession && viewMode.value === 'workspace') {
      store.closeActiveSession()
    }
  }
}

watch(
  [
    viewMode,
    showPersonalCenter,
    personalCenterSubOpen,
    () => store.groupChat?.activeGroupId,
    () => store.activeSession?.serverId,
    () => store.activeSession?.sessionId,
    () => store.currentUser?.username,
    () => store.authRequiresLogin,
  ],
  persistMobileLastPage,
)

onMounted(() => {
  void connectAndRestoreInitialMobilePage()
  window.addEventListener('keydown', handleKeydown)
  window.addEventListener('pagehide', persistMobileLastPage)
  document.addEventListener('visibilitychange', onVisibilityPersist)
  desktopMedia = window.matchMedia('(min-width: 48rem)')
  isDesktop.value = desktopMedia.matches
  desktopMedia.addEventListener('change', onBreakpointChange)
  viewport = window.visualViewport
  viewport?.addEventListener('resize', syncViewport)
  document.addEventListener('focusin', onFocusChange)
  document.addEventListener('focusout', onFocusChange)
  syncViewport()
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown)
  window.removeEventListener('pagehide', persistMobileLastPage)
  document.removeEventListener('visibilitychange', onVisibilityPersist)
  todoCountAbort?.abort()
  todoCountAbort = undefined
  desktopMedia?.removeEventListener('change', onBreakpointChange)
  viewport?.removeEventListener('resize', syncViewport)
  document.removeEventListener('focusin', onFocusChange)
  document.removeEventListener('focusout', onFocusChange)
})
</script>

<template>
  <OfflineNotice
    :visible="!store.authRequiresLogin && store.showOfflineNotice"
    :redirect-message="store.homeRedirectNotice"
    @dismiss="store.dismissOfflineNotice"
  />

  <AuthGateView v-if="store.authRequiresLogin" />

  <PersonalCenterPage v-else-if="showPersonalCenter && isDesktop" @close="showPersonalCenter = false" />

  <div
    v-else
    class="workspace-viewport relative flex flex-col overflow-hidden dot-canvas text-studio-ink"
    :data-keyboard-open="isKeyboardOpen ? 'true' : undefined"
    :style="keyboardHeight ? { '--workspace-viewport-height': `${keyboardHeight}px` } : undefined"
  >
    <TopHeader
      :inert="coordinatorOpen"
      :view-mode="viewMode"
      :todo-count="todoCount"
      @update:view-mode="setViewMode"
      @open-account="showPersonalCenter = true"
    />

    <PersonalCenterPage
      v-if="showPersonalCenter && !isDesktop"
      v-model:mobile-sub-open="personalCenterSubOpen"
      class="min-h-0 flex-1"
      @close="selectMobileTab('bot')"
    />

    <MaisTodosView
      v-else-if="viewMode === 'todos'"
      :active="viewMode === 'todos' && !showPersonalCenter"
      @update:count="todoCount = $event"
    />

    <BotWorkspaceView
      v-else-if="viewMode === 'bot'"
      v-model:mobile-roster-open="botRosterMobileOpen"
      v-model:mobile-details-open="botDetailsMobileOpen"
      @open-workspace="setViewMode('workspace')"
      @open-raw-session="openRawSessionFromBot"
      @open-coordinator="openCoordinator($event)"
    />

    <div v-else class="flex min-h-0 flex-1">
      <div v-if="coordinatorOpen" class="absolute inset-0 z-30 bg-black/60 md:hidden" aria-hidden="true" @click="closeCoordinator()" />
      <LeftCoordinatorPanel
        ref="leftPanelRef"
        :mobile-open="coordinatorOpen"
        @close="closeCoordinator()"
        @open-session="openCoordinatorSession"
      />

      <main :inert="coordinatorOpen" class="dot-canvas relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <div
          v-if="store.groupChat?.activeGroupId"
          class="flex items-center justify-between border-b border-studio-border bg-studio-panel px-4 py-1.5 text-xs"
        >
          <span class="text-studio-muted">正在查看会话，群聊进度已保留</span>
          <button type="button" class="font-medium text-studio-accent hover:underline" @click="returnToGroupChat">
            返回群聊
          </button>
        </div>
        <SessionChatView v-if="store.activeSession" />
        <AgentCardsCanvas v-else :anchor-el="leftPanelRef?.anchorEl ?? null" @new-session="openNewSession" @open-coordinator="openCoordinator" />
      </main>
    </div>

    <MobileBottomNav
      v-if="showMobileBottomNav"
      :active-tab="activeMobileTab"
      :todo-count="todoCount"
      :has-running-bot="hasRunningBot"
      @select="selectMobileTab"
    />

    <NewSessionModal :open="showNewSession" :initial-server-id="newSessionServerId" @created="viewMode = 'workspace'" @close="showNewSession = false; newSessionServerId = undefined" />
  </div>
</template>
