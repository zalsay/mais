<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { BotGoalState } from '../types.js'

const props = withDefaults(defineProps<{
  goal?: BotGoalState | null
  busy?: boolean
  inset?: boolean
}>(), {
  goal: null,
  busy: false,
  inset: true,
})

const emit = defineEmits<{
  edit: [objective: string]
  pause: []
  resume: []
  clear: []
}>()

const editing = ref(false)
const draft = ref('')
const clearedGoalId = ref<string | null>(null)
const barRef = ref<HTMLElement | null>(null)

const visibleGoal = computed(() => {
  const g = props.goal
  if (!g || g.phase === 'complete' || g.id === clearedGoalId.value) return null
  return g
})

const phaseLabel = computed(() => {
  const g = visibleGoal.value
  if (!g) return ''
  if (g.phase === 'paused') return '已暂停的目标'
  if (g.phase === 'blocked') return '受阻的目标'
  if (g.activation === 'disarmed') return '待继续的目标'
  return '进行中的目标'
})

const shouldResume = computed(() => {
  const g = visibleGoal.value
  if (!g) return false
  return g.phase !== 'active' || g.activation === 'disarmed'
})

const barTitle = computed(() => {
  const g = visibleGoal.value
  if (!g) return undefined
  if (g.phase === 'blocked' && g.blockedReason?.message) {
    return `${g.blockedReason.message} — ${g.objective}`
  }
  return g.objective
})

watch(() => props.goal?.id, () => {
  editing.value = false
  draft.value = ''
  clearedGoalId.value = null
})

function startEdit(): void {
  const g = visibleGoal.value
  if (!g || props.busy) return
  draft.value = g.objective
  editing.value = true
  void nextTick(() => {
    const input = barRef.value?.querySelector<HTMLInputElement>('[data-goal-edit-input]')
    input?.focus()
    input?.select()
  })
}

function cancelEdit(): void {
  editing.value = false
  draft.value = ''
}

function saveEdit(): void {
  const trimmed = draft.value.trim()
  if (!trimmed || props.busy) return
  editing.value = false
  emit('edit', trimmed)
}

function clearGoal(): void {
  const g = visibleGoal.value
  if (!g || props.busy) return
  clearedGoalId.value = g.id
  emit('clear')
}
</script>

<template>
  <div
    v-if="visibleGoal"
    ref="barRef"
    class="bt-gbar"
    :data-inset="inset ? 'true' : undefined"
    data-testid="mais-goal-bar"
  >
    <div v-if="editing" class="bt-gbar-panel bt-gbar-edit">
      <input
        v-model="draft"
        data-goal-edit-input
        type="text"
        aria-label="目标内容"
        class="bt-gbar-input"
        @keydown.enter.prevent="saveEdit"
        @keydown.esc.prevent="cancelEdit"
      />
      <div class="bt-gbar-actions">
        <button
          type="button"
          class="bt-gbar-btn"
          aria-label="保存目标"
          title="保存目标"
          :disabled="busy || !draft.trim()"
          @click="saveEdit"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">check</span>
        </button>
        <button
          type="button"
          class="bt-gbar-btn"
          aria-label="取消编辑"
          title="取消编辑"
          :disabled="busy"
          @click="cancelEdit"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
        </button>
      </div>
    </div>

    <div v-else class="bt-gbar-panel" :title="barTitle">
      <span class="bt-gbar-glyph" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none">
          <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.35" stroke-dasharray="28 6" />
          <circle cx="8" cy="8" r="2.75" stroke="currentColor" stroke-width="1.35" />
          <path d="M10.5 5.5L13.5 2.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
        </svg>
      </span>
      <span class="bt-gbar-label">{{ phaseLabel }}</span>
      <span class="bt-gbar-objective">{{ visibleGoal.objective }}</span>

      <div class="bt-gbar-actions">
        <button
          type="button"
          class="bt-gbar-btn"
          aria-label="编辑目标"
          title="编辑目标"
          :disabled="busy"
          @click="startEdit"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">edit_square</span>
        </button>
        <button
          type="button"
          class="bt-gbar-btn"
          aria-label="清除目标"
          title="清除目标"
          :disabled="busy"
          @click="clearGoal"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">delete</span>
        </button>
        <button
          type="button"
          class="bt-gbar-btn"
          :aria-label="shouldResume ? '恢复目标' : '暂停目标'"
          :title="shouldResume ? '恢复目标' : '暂停目标'"
          :disabled="busy"
          @click="shouldResume ? emit('resume') : emit('pause')"
        >
          <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">
            {{ shouldResume ? 'play_circle' : 'pause_circle' }}
          </span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.bt-gbar {
  margin: 0 0 8px;
}

.bt-gbar[data-inset="true"] {
  margin: 0 16px 8px;
}

.bt-gbar-panel {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 4px 6px 4px 12px;
  border-radius: 10px;
  border: 0.5px solid var(--bt-line-2, rgba(255, 255, 255, 0.14));
  background: color-mix(in srgb, var(--bt-card, var(--color-studio-panel, #1f1f1f)) 94%, var(--bt-ink, #fff) 3%);
  color: var(--bt-ink, var(--color-studio-ink, #f9fafb));
  box-shadow: 0 2px 10px -2px rgba(0, 0, 0, 0.16);
}

.bt-gbar-glyph {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--bt-ink-3, var(--color-studio-muted, rgb(151, 157, 166)));
}

.bt-gbar-label {
  flex: none;
  font-size: 13px;
  font-weight: 500;
  line-height: 22px;
  color: var(--bt-ink, var(--color-studio-ink, #f9fafb));
  white-space: nowrap;
}

.bt-gbar-objective {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  color: var(--bt-ink-2, var(--color-studio-muted, rgb(186, 192, 200)));
}

.bt-gbar-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 26px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--bt-accent, var(--color-studio-accent, #6567ce));
  background: transparent;
  color: var(--bt-ink, var(--color-studio-ink, #f9fafb));
  font: inherit;
  font-size: 13px;
  outline: 0;
}

.bt-gbar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.bt-gbar-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--bt-ink-3, var(--color-studio-muted, rgb(151, 157, 166)));
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}

.bt-gbar-btn:hover:not(:disabled) {
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink, rgb(249, 250, 251));
}

.bt-gbar-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.bt-gbar-btn .material-symbols-outlined {
  font-size: 15px;
}
</style>
