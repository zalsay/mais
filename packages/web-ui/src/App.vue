<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import AgentCardsCanvas from './components/AgentCardsCanvas.vue'
import AuthGateView from './components/AuthGateView.vue'
import LeftCoordinatorPanel from './components/LeftCoordinatorPanel.vue'
import NewSessionModal from './components/NewSessionModal.vue'
import OfflineNotice from './components/OfflineNotice.vue'
import PersonalCenterPage from './components/PersonalCenterPage.vue'
import SessionChatView from './components/SessionChatView.vue'
import TopHeader from './components/TopHeader.vue'
import { useHubStore } from './stores/hubStore.js'
import { getKeyboardViewportHeight } from './utils/responsive.js'

const store = useHubStore()
const leftPanelRef = ref<InstanceType<typeof LeftCoordinatorPanel> | null>(null)
const coordinatorOpen = ref(false)
const keyboardHeight = ref<number>()
let coordinatorTrigger: HTMLElement | undefined
let desktopMedia: MediaQueryList | undefined
let viewport: VisualViewport | null = null

const showNewSession = ref(false)
const showPersonalCenter = ref(false)

function openCoordinator(trigger: HTMLElement): void {
  if (desktopMedia?.matches) return
  coordinatorTrigger = trigger
  coordinatorOpen.value = true
  void nextTick(() => leftPanelRef.value?.focusCloseButton())
}

function closeCoordinator(restoreFocus = true): void {
  const trigger = coordinatorTrigger
  coordinatorTrigger = undefined
  coordinatorOpen.value = false
  if (restoreFocus) void nextTick(() => trigger?.focus())
}

function syncViewport(): void {
  keyboardHeight.value = getKeyboardViewportHeight(desktopMedia?.matches ?? false, window.innerHeight, viewport)
}

function onBreakpointChange(): void {
  if (desktopMedia?.matches && coordinatorOpen.value) {
    closeCoordinator(false)
    void nextTick(() => leftPanelRef.value?.focusComposer())
  }
  syncViewport()
}

watch(() => store.authRequiresLogin, (required) => {
  if (required) {
    closeCoordinator(false)
    showPersonalCenter.value = false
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
    } else if (store.activeSession) {
      store.closeActiveSession()
    }
  }
}

onMounted(() => {
  void store.connectHub()
  window.addEventListener('keydown', handleKeydown)
  desktopMedia = window.matchMedia('(min-width: 48rem)')
  desktopMedia.addEventListener('change', onBreakpointChange)
  viewport = window.visualViewport
  viewport?.addEventListener('resize', syncViewport)
  syncViewport()
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown)
  desktopMedia?.removeEventListener('change', onBreakpointChange)
  viewport?.removeEventListener('resize', syncViewport)
})
</script>

<template>
  <OfflineNotice
    :visible="!store.authRequiresLogin && store.showOfflineNotice"
    :redirect-message="store.homeRedirectNotice"
    @dismiss="store.dismissOfflineNotice"
  />

  <AuthGateView v-if="store.authRequiresLogin" />

  <PersonalCenterPage v-else-if="showPersonalCenter" @close="showPersonalCenter = false" />

  <div
    v-else
    class="workspace-viewport relative flex flex-col overflow-hidden bg-studio-bg text-studio-ink"
    :style="keyboardHeight ? { '--workspace-viewport-height': `${keyboardHeight}px` } : undefined"
  >
    <TopHeader
      :inert="coordinatorOpen"
      :coordinator-open="coordinatorOpen"
      @open-coordinator="openCoordinator"
      @open-new-session="showNewSession = true"
      @open-account="showPersonalCenter = true"
    />

    <div class="flex min-h-0 flex-1">
      <div v-if="coordinatorOpen" class="absolute inset-0 z-30 bg-black/60 md:hidden" aria-hidden="true" @click="closeCoordinator()" />
      <LeftCoordinatorPanel
        ref="leftPanelRef"
        :mobile-open="coordinatorOpen"
        @close="closeCoordinator()"
        @open-session="coordinatorOpen && closeCoordinator()"
      />

      <main :inert="coordinatorOpen" class="dot-canvas relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <SessionChatView v-if="store.activeSession" />
        <AgentCardsCanvas v-else :anchor-el="leftPanelRef?.anchorEl ?? null" />
      </main>
    </div>

    <NewSessionModal :open="showNewSession" @close="showNewSession = false" />
  </div>
</template>
