<script setup lang="ts">
import { useHubStore } from '../stores/hubStore.js'
import PersonalAgentAvatar from './PersonalAgentAvatar.vue'

defineProps<{ coordinatorOpen: boolean }>()
const emit = defineEmits<{
  openCoordinator: [trigger: HTMLElement]
  openNewSession: []
  openAccount: []
}>()

const store = useHubStore()
</script>

<template>
  <header class="workspace-header relative z-20 flex shrink-0 items-center justify-between gap-2 border-b border-studio-border bg-studio-header px-3 md:gap-4 md:px-4 transition-colors">
    <div class="flex min-w-0 items-center gap-2 md:gap-3">
      <PersonalAgentAvatar :mood="store.avatarMood" :size="38" />
      <div class="min-w-0">
        <div class="flex items-center">
          <span class="max-w-full truncate text-xs font-semibold text-studio-ink">Mais</span>
        </div>
        <div class="hidden truncate font-mono text-[11px] text-studio-muted md:block">
          {{ store.moodSubtitle }}
        </div>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-1.5 md:gap-2">
      <button
        type="button"
        class="studio-header-btn mobile-tap relative z-20 px-0 border border-studio-border aurora-surface text-studio-accent md:hidden"
        aria-label="打开协调面板"
        aria-controls="coordinator-panel"
        :aria-expanded="coordinatorOpen"
        @click="emit('openCoordinator', $event.currentTarget as HTMLElement)"
      >
        <svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.8-3.2A7.5 7.5 0 1 1 20 11.5Z" />
          <path d="M9 11.5h7" />
        </svg>
      </button>

      <button
        type="button"
        class="studio-header-btn mobile-tap min-w-0 border border-studio-border aurora-surface font-medium text-studio-ink hover:border-studio-accent/50 transition-colors"
        @click="emit('openAccount')"
      >
        <span aria-hidden="true" class="material-symbols-outlined text-base text-studio-accent">person</span>
        <span class="max-w-32 truncate">{{ store.currentUser?.displayName || '个人中心' }}</span>
      </button>

      <button
        type="button"
        class="studio-header-btn mobile-tap relative z-20 bg-studio-accent text-studio-on-accent font-semibold hover:opacity-90 transition-opacity"
        aria-label="新建会话"
        @click="emit('openNewSession')"
      >
        <svg aria-hidden="true" class="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M12 5v14M5 12h14" />
        </svg>
        <span class="hidden min-[360px]:inline">新建会话</span>
      </button>
    </div>
  </header>
</template>
