<script setup lang="ts">
import { useHubStore } from '../stores/hubStore.js'
import PersonalAgentAvatar from './PersonalAgentAvatar.vue'

defineProps<{ viewMode: 'workspace' | 'bot' }>()
const emit = defineEmits<{
  'update:viewMode': [mode: 'workspace' | 'bot']
  openAccount: []
}>()

const store = useHubStore()
</script>

<template>
  <header class="workspace-header relative z-20 hidden md:flex shrink-0 items-center justify-between gap-2 border-b border-studio-border bg-studio-header px-3 md:gap-4 md:px-4 transition-colors">
    <div class="flex min-w-0 items-center gap-2 md:gap-3">
      <button
        type="button"
        class="group flex min-w-0 items-center gap-2 rounded-xl border border-transparent px-1.5 py-1 -ml-1.5 text-left transition-colors hover:border-studio-border/80 hover:bg-studio-panel/70 cursor-pointer md:gap-2.5"
        :aria-label="store.currentUser?.displayName ? `个人中心（${store.currentUser.displayName}）` : '个人中心'"
        :title="store.currentUser?.displayName ? `${store.currentUser.displayName} · 点击进入个人中心` : '点击进入个人中心'"
        @click="emit('openAccount')"
      >
        <PersonalAgentAvatar :mood="store.avatarMood" :size="36" :interactive="false" />
        <div class="min-w-0">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="shrink-0 text-xs font-semibold text-studio-ink">Mais</span>
            <span class="inline-flex max-w-28 items-center gap-0.5 rounded-md bg-studio-accent-soft/80 px-1.5 py-0.5 text-[10px] font-medium text-studio-accent">
              <span aria-hidden="true" class="material-symbols-outlined text-[12px]">person</span>
              <span class="truncate">{{ store.currentUser?.displayName || '个人中心' }}</span>
            </span>
          </div>
          <div class="hidden truncate font-mono text-[11px] text-studio-muted md:block">
            {{ store.moodSubtitle }}
          </div>
        </div>
      </button>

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

    <div id="top-header-bot-slot" class="flex min-w-0 shrink items-center justify-end gap-2" />
  </header>
</template>
