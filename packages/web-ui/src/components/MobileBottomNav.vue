<script setup lang="ts">
export type MobileTabId = 'todos' | 'bot' | 'workspace' | 'account'

defineProps<{
  activeTab: MobileTabId
  todoCount?: number
  botAttentionCount?: number
  hasRunningBot?: boolean
}>()

const emit = defineEmits<{
  select: [tab: MobileTabId]
}>()

const tabs: ReadonlyArray<{ id: MobileTabId; label: string; icon: string }> = [
  { id: 'todos', label: '待办', icon: 'checklist' },
  { id: 'bot', label: '对话', icon: 'forum' },
  { id: 'workspace', label: '工作台', icon: 'grid_view' },
  { id: 'account', label: '我的', icon: 'person' },
]
</script>

<template>
  <nav
    aria-label="移动端主导航"
    class="mobile-bottom-nav md:hidden"
  >
    <button
      v-for="tab in tabs"
      :key="tab.id"
      type="button"
      class="mobile-bottom-nav__item"
      :aria-current="activeTab === tab.id ? 'page' : undefined"
      @click="emit('select', tab.id)"
    >
      <span class="mobile-bottom-nav__icon">
        <span aria-hidden="true" class="material-symbols-outlined mobile-bottom-nav__glyph">
          {{ tab.icon }}
        </span>
        <span
          v-if="(tab.id === 'todos' && (todoCount ?? 0) > 0) || (tab.id === 'bot' && (hasRunningBot || (botAttentionCount ?? 0) > 0))"
          class="mobile-bottom-nav__badge"
          aria-hidden="true"
        />
      </span>
      <span class="mobile-bottom-nav__label">{{ tab.label }}</span>
    </button>
  </nav>
</template>
