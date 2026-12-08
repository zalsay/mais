<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { QueuedMessageItem } from '../types.js'

const props = withDefaults(defineProps<{
  items: readonly QueuedMessageItem[]
  busyItemId?: string | null
  attached?: boolean
}>(), {
  busyItemId: null,
  attached: false,
})

const emit = defineEmits<{
  edit: [itemId: string, text: string]
  steer: [itemId: string]
  remove: [itemId: string]
}>()

const visibleItems = computed(() => props.items.filter(item => item.placement !== 'context'))
const rowCount = computed(() => visibleItems.value.length)
const collapsed = ref(false)
const editingId = ref<string | null>(null)
const editingText = ref('')
const dockRef = ref<HTMLElement | null>(null)

const expanded = computed(() => !collapsed.value || editingId.value !== null)
const listVisible = computed(() => rowCount.value === 1 || expanded.value)

watch(visibleItems, (list) => {
  if (editingId.value && !list.some(item => item.id === editingId.value)) {
    editingId.value = null
    editingText.value = ''
  }
  if (list.length <= 1) collapsed.value = false
})

function startEdit(item: QueuedMessageItem): void {
  if (props.busyItemId) return
  editingId.value = item.id
  editingText.value = item.text
  void nextTick(() => {
    const input = dockRef.value?.querySelector<HTMLInputElement>('[data-queue-edit-input]')
    input?.focus()
    input?.select()
  })
}

function cancelEdit(): void {
  editingId.value = null
  editingText.value = ''
}

function saveEdit(itemId: string): void {
  const next = editingText.value.trim()
  if (!next || props.busyItemId) return
  editingId.value = null
  editingText.value = ''
  emit('edit', itemId, next)
}
</script>

<template>
  <div
    v-if="rowCount > 0"
    ref="dockRef"
    class="bt-qdock"
    :data-attached="attached ? 'true' : undefined"
    data-testid="mais-queue-dock"
  >
    <div class="bt-qdock-panel">
      <button
        v-if="rowCount > 1"
        type="button"
        class="bt-qdock-head"
        :aria-expanded="expanded"
        :disabled="Boolean(busyItemId) || editingId !== null"
        @click="collapsed = !collapsed"
      >
        <span class="bt-qdock-lead material-symbols-outlined ui-icon-sm" aria-hidden="true">queue_music</span>
        <span class="bt-qdock-count">排队中（{{ rowCount }}）</span>
        <span class="bt-qdock-chev material-symbols-outlined ui-icon-sm" aria-hidden="true">
          {{ expanded ? 'expand_more' : 'expand_less' }}
        </span>
      </button>

      <ul v-show="listVisible" class="bt-qdock-list" aria-label="排队消息列表">
        <li v-for="item in visibleItems" :key="item.id" class="bt-qdock-row">
          <span
            v-if="rowCount === 1"
            class="bt-qdock-lead material-symbols-outlined ui-icon-sm"
            aria-hidden="true"
          >
            {{ item.placement === 'steering' ? 'bolt' : 'schedule' }}
          </span>
          <span v-else-if="item.placement === 'steering'" class="bt-qdock-tag">插队中</span>

          <input
            v-if="editingId === item.id"
            v-model="editingText"
            data-queue-edit-input
            type="text"
            aria-label="编辑排队消息内容"
            class="bt-qdock-input"
            @keydown.enter.prevent="saveEdit(item.id)"
            @keydown.esc.prevent="cancelEdit"
          />
          <span v-else class="bt-qdock-preview" :title="item.text">
            {{ item.text }}
          </span>

          <div class="bt-qdock-actions">
            <template v-if="editingId === item.id">
              <button
                type="button"
                class="bt-qdock-btn"
                aria-label="保存排队消息"
                title="保存"
                :disabled="Boolean(busyItemId) || !editingText.trim()"
                @click="saveEdit(item.id)"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">check</span>
              </button>
              <button
                type="button"
                class="bt-qdock-btn"
                aria-label="取消编辑排队消息"
                title="取消"
                @click="cancelEdit"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
              </button>
            </template>
            <template v-else>
              <button
                type="button"
                class="bt-qdock-btn"
                aria-label="编辑排队消息"
                title="编辑"
                :disabled="Boolean(busyItemId)"
                @click="startEdit(item)"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">edit</span>
              </button>
              <button
                v-if="item.placement === 'queued'"
                type="button"
                class="bt-qdock-btn"
                aria-label="立即插队发送"
                title="立即插队发送 (Steer)"
                :disabled="Boolean(busyItemId)"
                @click="emit('steer', item.id)"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">arrow_upward</span>
              </button>
              <button
                type="button"
                class="bt-qdock-btn"
                aria-label="移除排队消息"
                title="移除"
                :disabled="Boolean(busyItemId)"
                @click="emit('remove', item.id)"
              >
                <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">delete</span>
              </button>
            </template>
          </div>
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.bt-qdock {
  margin: 0 0 8px;
}

.bt-qdock[data-attached="true"] {
  margin: 0 12px -1px;
}

.bt-qdock-panel {
  overflow: hidden;
  border-radius: 12px;
  border: 0.5px solid var(--bt-line-2, rgba(255, 255, 255, 0.14));
  background: var(--bt-card, color-mix(in srgb, var(--color-studio-panel, #1f1f1f) 90%, transparent));
  color: var(--bt-ink, var(--color-studio-ink, #f9fafb));
}

.bt-qdock[data-attached="true"] .bt-qdock-panel {
  border-radius: 12px 12px 0 0;
  border-bottom: 0;
  background: color-mix(in srgb, var(--bt-card, #1f1f1f) 92%, var(--bt-ink, #fff) 4%);
}

.bt-qdock-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 34px;
  padding: 4px 10px 4px 12px;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.bt-qdock-head:disabled {
  cursor: default;
}

.bt-qdock-lead {
  flex: none;
  color: var(--bt-ink-3, var(--color-studio-muted, rgb(151, 157, 166)));
  font-size: 16px;
}

.bt-qdock-count {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 500;
}

.bt-qdock-chev {
  flex: none;
  color: var(--bt-ink-3, var(--color-studio-muted, rgb(151, 157, 166)));
  font-size: 16px;
}

.bt-qdock-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 168px;
  overflow-y: auto;
}

.bt-qdock-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 4px 6px 4px 12px;
}

.bt-qdock-row + .bt-qdock-row,
.bt-qdock-head + .bt-qdock-list .bt-qdock-row:first-child {
  box-shadow: inset 0 1px 0 var(--bt-line, rgba(255, 255, 255, 0.08));
}

.bt-qdock-tag {
  flex: none;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-accent, var(--color-studio-accent, #6567ce));
  font-size: 11px;
  font-weight: 500;
}

.bt-qdock-preview {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  color: var(--bt-ink-2, var(--color-studio-ink, #f9fafb));
}

.bt-qdock-input {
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

.bt-qdock-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}

.bt-qdock-btn {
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

.bt-qdock-btn:hover:not(:disabled) {
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink, rgb(249, 250, 251));
}

.bt-qdock-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.bt-qdock-btn .material-symbols-outlined {
  font-size: 15px;
}
</style>
