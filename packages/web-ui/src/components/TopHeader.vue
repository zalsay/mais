<script setup lang="ts">
import { ref } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import PersonalAgentAvatar from './PersonalAgentAvatar.vue'

defineProps<{ coordinatorOpen: boolean; coordinatorExpanded: boolean; leftPanelOpen: boolean; viewMode: 'workspace' | 'bot' }>()
const emit = defineEmits<{
  'update:viewMode': [mode: 'workspace' | 'bot']
  toggleLeftPanel: [trigger: HTMLElement]
  toggleCoordinatorExpanded: []
  openAccount: []
}>()

const store = useHubStore()
const expandButton = ref<HTMLButtonElement | null>(null)
defineExpose({
  focusExpandButton: () => expandButton.value?.focus(),
})
</script>

<template>
  <header class="workspace-header relative z-20 hidden md:flex shrink-0 items-center justify-between gap-2 border-b border-studio-border bg-studio-header px-3 md:gap-4 md:px-4 transition-colors">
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

      <nav
        aria-label="页面视图切换"
        class="ml-1 md:ml-3 inline-flex items-center rounded-xl border border-studio-border bg-studio-bg/65 p-0.5 shrink-0"
      >
        <button
          type="button"
          :aria-pressed="viewMode === 'bot'"
          class="mobile-tap inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer"
          :class="viewMode === 'bot'
            ? 'bg-studio-accent text-studio-on-accent shadow-sm'
            : 'text-studio-muted hover:text-studio-ink'"
          @click="emit('update:viewMode', 'bot')"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">smart_toy</span>
          <span>Bot 对话</span>
          <span
            v-if="store.maisBotSessions.length > 0"
            class="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 font-mono text-[10px] leading-none tabular-nums"
            :class="viewMode === 'bot' ? 'bg-black/25 text-studio-on-accent' : 'bg-studio-accent-soft text-studio-accent'"
          >
            {{ store.maisBotSessions.length }}
          </span>
        </button>
        <button
          type="button"
          :aria-pressed="viewMode === 'workspace'"
          class="mobile-tap inline-flex items-center gap-1.5 rounded-[10px] px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer"
          :class="viewMode === 'workspace'
            ? 'bg-studio-accent text-studio-on-accent shadow-sm'
            : 'text-studio-muted hover:text-studio-ink'"
          @click="emit('update:viewMode', 'workspace')"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">grid_view</span>
          <span>工作台</span>
        </button>
      </nav>
    </div>

    <div class="flex shrink-0 items-center gap-1.5 md:gap-2">
      <button
        type="button"
        class="studio-header-btn mobile-tap relative z-20 px-0 border transition-colors cursor-pointer"
        :class="leftPanelOpen
          ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-accent'
          : 'border-studio-border aurora-surface text-studio-muted hover:text-studio-ink hover:border-studio-accent/45'"
        id="mais-bot-trigger"
        :aria-label="leftPanelOpen ? '收起左侧对话区' : '展开左侧对话区'"
        :title="leftPanelOpen ? '收起左侧对话区' : '展开左侧对话区'"
        aria-controls="coordinator-panel"
        :aria-pressed="leftPanelOpen"
        :aria-expanded="coordinatorOpen"
        @click="emit('toggleLeftPanel', $event.currentTarget as HTMLElement)"
      >
        <span aria-hidden="true" class="material-symbols-outlined">chat</span>
      </button>

      <button
        v-if="viewMode === 'workspace'"
        ref="expandButton"
        type="button"
        class="studio-header-btn mobile-tap relative z-20 px-0 border transition-colors cursor-pointer"
        :class="coordinatorExpanded
          ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-accent'
          : 'border-studio-border aurora-surface text-studio-muted hover:text-studio-ink hover:border-studio-accent/45'"
        :aria-label="coordinatorExpanded ? '收起 Mais Bot 全页' : '全页展开 Mais Bot'"
        :title="coordinatorExpanded ? '收起全页' : '全页展开'"
        :aria-expanded="coordinatorExpanded"
        @click="emit('toggleCoordinatorExpanded')"
      >
        <span aria-hidden="true" class="material-symbols-outlined">
          {{ coordinatorExpanded ? 'fullscreen_exit' : 'fullscreen' }}
        </span>
      </button>

      <button
        type="button"
        class="studio-header-btn mobile-tap min-w-0 border border-studio-border aurora-surface font-medium text-studio-ink hover:border-studio-accent/50 transition-colors cursor-pointer"
        @click="emit('openAccount')"
      >
        <span aria-hidden="true" class="material-symbols-outlined text-studio-accent">person</span>
        <span class="max-w-32 truncate">{{ store.currentUser?.displayName || '个人中心' }}</span>
      </button>
    </div>
  </header>
</template>
