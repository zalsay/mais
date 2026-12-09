<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import AgentCardsCanvas from './components/AgentCardsCanvas.vue'
import AuthGateView from './components/AuthGateView.vue'
import BotWorkspaceView from './components/BotWorkspaceView.vue'
import LeftCoordinatorPanel from './components/LeftCoordinatorPanel.vue'
import MobileBottomNav, { type MobileTabId } from './components/MobileBottomNav.vue'
import NewSessionModal from './components/NewSessionModal.vue'
import OfflineNotice from './components/OfflineNotice.vue'
import PersonalCenterPage from './components/PersonalCenterPage.vue'
import SessionChatView from './components/SessionChatView.vue'
import TopHeader from './components/TopHeader.vue'
import { useHubStore } from './stores/hubStore.js'
import { getKeyboardViewportHeight, isEditableTarget, isMobileKeyboardVisible } from './utils/responsive.js'

const store = useHubStore()
const topHeaderRef = ref<InstanceType<typeof TopHeader> | null>(null)
const leftPanelRef = ref<InstanceType<typeof LeftCoordinatorPanel> | null>(null)
const coordinatorOpen = ref(false)
const coordinatorExpanded = ref(false)
const desktopLeftOpen = ref(true)
const botRosterMobileOpen = ref(false)
const botDetailsMobileOpen = ref(false)
const personalCenterSubOpen = ref(false)
const isDesktop = ref(true)
const keyboardHeight = ref<number>()
const isKeyboardOpen = ref(false)
let baselineViewportHeight = 0
let coordinatorTrigger: HTMLElement | undefined
let desktopMedia: MediaQueryList | undefined
let viewport: VisualViewport | null = null

const leftPanelOpen = computed(() => {
  if (isDesktop.value) return desktopLeftOpen.value
  return viewMode.value === 'bot' ? botRosterMobileOpen.value : coordinatorOpen.value
})

const showNewSession = ref(false)
const newSessionServerId = ref<string | undefined>()
const showPersonalCenter = ref(false)
const viewMode = ref<'workspace' | 'bot'>('bot')

const activeMobileTab = computed<MobileTabId>(() => {
  if (showPersonalCenter.value) return 'account'
  return viewMode.value === 'workspace' ? 'workspace' : 'bot'
})

const hasRunningBot = computed(() =>
  store.nativeChat.running
  || store.coordinatorBusy
  || Boolean(store.coordinatorActiveId)
  || store.sessions.some(s => s.running || Boolean(s.pendingApproval) || Boolean(s.pendingQuestion)),
)

const showMobileBottomNav = computed(() => {
  if (isDesktop.value || store.authRequiresLogin || isKeyboardOpen.value) return false
  if (showNewSession.value || coordinatorOpen.value || coordinatorExpanded.value) return false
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

function setViewMode(mode: 'workspace' | 'bot'): void {
  if (mode === viewMode.value) return
  viewMode.value = mode
  if (mode === 'workspace') {
    store.closeActiveSession()
  } else if (store.hubConnected) {
    coordinatorExpanded.value = false
    closeCoordinator(false)
    void store.refreshMaisBotSessions()
  }
}

function openRawSessionFromBot(serverId: string, sessionId: string): void {
  viewMode.value = 'workspace'
  void store.openSession(serverId, sessionId)
}

function openNewSession(serverId?: string): void {
  newSessionServerId.value = serverId
  showNewSession.value = true
}

function toggleLeftPanel(trigger: HTMLElement): void {
  if (desktopMedia?.matches) {
    desktopLeftOpen.value = !desktopLeftOpen.value
    return
  }
  if (viewMode.value === 'bot') {
    botRosterMobileOpen.value = !botRosterMobileOpen.value
    return
  }
  if (coordinatorOpen.value) {
    closeCoordinator()
  } else {
    openCoordinator(trigger)
  }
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

function toggleCoordinatorExpanded(): void {
  coordinatorExpanded.value = !coordinatorExpanded.value
  // Keep a visible focus target if the viewport changed to mobile while expanded.
  if (!coordinatorExpanded.value && desktopMedia?.matches === false && !coordinatorOpen.value) {
    void nextTick(() => document.getElementById('mais-bot-trigger')?.focus())
  } else {
    void nextTick(() => topHeaderRef.value?.focusExpandButton())
  }
}

function openCoordinatorSession(): void {
  coordinatorExpanded.value = false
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
    if (!coordinatorExpanded.value) void nextTick(() => leftPanelRef.value?.focusComposer())
  }
  if (desktopMedia?.matches && botRosterMobileOpen.value) {
    botRosterMobileOpen.value = false
  }
  syncViewport()
}

watch(() => store.authRequiresLogin, (required) => {
  if (required) {
    coordinatorExpanded.value = false
    closeCoordinator(false)
    showPersonalCenter.value = false
    viewMode.value = 'bot'
  }
})

function handleKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && !e.defaultPrevented) {
    if (showPersonalCenter.value) {
      showPersonalCenter.value = false
    } else if (coordinatorExpanded.value) {
      toggleCoordinatorExpanded()
    } else if (coordinatorOpen.value) {
      closeCoordinator()
    } else if (store.isDrawerOpen) {
      store.isDrawerOpen = false
    } else if (store.activeSession && viewMode.value === 'workspace') {
      store.closeActiveSession()
    }
  }
}

onMounted(() => {
  void store.connectHub()
  window.addEventListener('keydown', handleKeydown)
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
      ref="topHeaderRef"
      :inert="coordinatorOpen && !coordinatorExpanded"
      :coordinator-open="coordinatorOpen"
      :coordinator-expanded="coordinatorExpanded"
      :left-panel-open="leftPanelOpen"
      :view-mode="viewMode"
      @update:view-mode="setViewMode"
      @toggle-left-panel="toggleLeftPanel"
      @toggle-coordinator-expanded="toggleCoordinatorExpanded"
      @open-account="showPersonalCenter = true"
    />

    <PersonalCenterPage
      v-if="showPersonalCenter && !isDesktop"
      v-model:mobile-sub-open="personalCenterSubOpen"
      class="min-h-0 flex-1"
      @close="selectMobileTab('bot')"
    />

    <BotWorkspaceView
      v-else-if="viewMode === 'bot'"
      :desktop-roster-open="desktopLeftOpen"
      v-model:mobile-roster-open="botRosterMobileOpen"
      v-model:mobile-details-open="botDetailsMobileOpen"
      @open-workspace="setViewMode('workspace')"
      @open-raw-session="openRawSessionFromBot"
      @open-coordinator="openCoordinator($event)"
    />

    <div v-else class="flex min-h-0 flex-1">
      <div v-if="coordinatorOpen && !coordinatorExpanded" class="absolute inset-0 z-30 bg-black/60 md:hidden" aria-hidden="true" @click="closeCoordinator()" />
      <LeftCoordinatorPanel
        ref="leftPanelRef"
        :mobile-open="coordinatorOpen"
        :desktop-open="desktopLeftOpen"
        :expanded="coordinatorExpanded"
        @close="closeCoordinator()"
        @open-session="openCoordinatorSession"
      />

      <main v-show="!coordinatorExpanded" :inert="coordinatorOpen" class="dot-canvas relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <SessionChatView v-if="store.activeSession" />
        <AgentCardsCanvas v-else :anchor-el="desktopLeftOpen ? (leftPanelRef?.anchorEl ?? null) : null" @new-session="openNewSession" @open-coordinator="openCoordinator" />
      </main>
    </div>

    <MobileBottomNav
      v-if="showMobileBottomNav"
      :active-tab="activeMobileTab"
      :has-running-bot="hasRunningBot"
      @select="selectMobileTab"
    />

    <NewSessionModal :open="showNewSession" :initial-server-id="newSessionServerId" @created="viewMode = 'workspace'" @close="showNewSession = false; newSessionServerId = undefined" />
  </div>
</template>
