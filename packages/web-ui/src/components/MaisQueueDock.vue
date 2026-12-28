<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { QueuedMessageItem } from '../types.js'

const props = withDefaults(defineProps<{
  items: readonly QueuedMessageItem[]
  busyItemId?: string | null
  attached?: boolean
  running?: boolean
}>(), {
  busyItemId: null,
  attached: false,
  running: true,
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
const moreMenuId = ref<string | null>(null)
const dockRef = ref<HTMLElement | null>(null)

const expanded = computed(() => !collapsed.value || editingId.value !== null)
const listVisible = computed(() => rowCount.value === 1 || expanded.value)

watch(visibleItems, (list) => {
  if (editingId.value && !list.some(item => item.id === editingId.value)) {
    editingId.value = null
    editingText.value = ''
  }
  if (moreMenuId.value && !list.some(item => item.id === moreMenuId.value)) {
    moreMenuId.value = null
  }
  if (list.length <= 1) collapsed.value = false
})

function onDocPointerDown(event: PointerEvent): void {
  if (!moreMenuId.value) return
  const target = event.target as HTMLElement | null
  if (target?.closest('[data-qdock-more]')) return
  moreMenuId.value = null
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown)
})

function startEdit(item: QueuedMessageItem): void {
  if (props.busyItemId || item.pending) return
  moreMenuId.value = null
  editingId.value = item.id
  editingText.value = item.text
  void nextTick(() => {
    const input = dockRef.value?.querySelector<HTMLTextAreaElement>('[data-queue-edit-input]')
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

function toggleMoreMenu(itemId: string): void {
  moreMenuId.value = moreMenuId.value === itemId ? null : itemId
}

function copyQueuedText(text: string): void {
  moreMenuId.value = null
  if (!text) return
  void navigator.clipboard?.writeText(text).catch(() => undefined)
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
        <span class="bt-qdock-lead" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none">
            <path d="M7.5 3.5H13.5M7.5 7.5H13.5M7.5 11.5H13.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
            <path d="M2.5 4V8.5C2.5 9.60457 3.39543 10.5 4.5 10.5H5.5M4.25 9L5.75 10.5L4.25 12" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
        <span class="bt-qdock-count">排队中（{{ rowCount }}）</span>
        <span class="bt-qdock-chev material-symbols-outlined ui-icon-sm" aria-hidden="true">
          {{ expanded ? 'expand_more' : 'expand_less' }}
        </span>
      </button>

      <ul v-show="listVisible" class="bt-qdock-list" aria-label="排队消息列表">
        <li v-for="item in visibleItems" :key="item.id" class="bt-qdock-row">
          <span v-if="rowCount === 1" class="bt-qdock-lead" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="15" height="15" fill="none">
              <path d="M7.5 3.5H13.5M7.5 7.5H13.5M7.5 11.5H13.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
              <path d="M2.5 4V8.5C2.5 9.60457 3.39543 10.5 4.5 10.5H5.5M4.25 9L5.75 10.5L4.25 12" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <span v-if="item.pending" class="bt-qdock-tag">发送中</span>
          <span v-else-if="item.placement === 'steering'" class="bt-qdock-tag">插队中</span>

          <textarea
            v-if="editingId === item.id"
            v-model="editingText"
            data-queue-edit-input
            rows="2"
            aria-label="编辑排队消息内容"
            title="Enter 保存 · Shift+Enter 换行"
            class="bt-qdock-input"
            @keydown.enter.exact.prevent="saveEdit(item.id)"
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
            <template v-else-if="!item.pending">
              <button
                v-if="item.placement === 'queued'"
                type="button"
                class="bt-qdock-steer"
                aria-label="立即插队发送"
                title="立即引导发送"
                :disabled="Boolean(busyItemId)"
                @click="emit('steer', item.id)"
              >
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
                  <path d="M3.5 3.5V8.5C3.5 9.32843 4.17157 10 5 10H12.5M10 7.5L12.5 10L10 12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                <span>引导</span>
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
              <div class="bt-qdock-more-wrap" data-qdock-more>
                <button
                  type="button"
                  class="bt-qdock-btn"
                  aria-label="更多排队操作"
                  title="更多"
                  :aria-expanded="moreMenuId === item.id"
                  :disabled="Boolean(busyItemId)"
                  @click="toggleMoreMenu(item.id)"
                >
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">more_horiz</span>
                </button>
                <div v-if="moreMenuId === item.id" class="bt-qdock-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="编辑排队消息"
                    class="bt-qdock-menu-item"
                    @click="startEdit(item)"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">edit</span>
                    <span>编辑排队消息</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="bt-qdock-menu-item"
                    @click="copyQueuedText(item.text)"
                  >
                    <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">content_copy</span>
                    <span>复制内容</span>
                  </button>
                </div>
              </div>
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
  margin: 0 16px -1px;
}

.bt-qdock-panel {
  position: relative;
  border-radius: 12px;
  border: var(--qdock-border-width, 0.5px) solid var(--qdock-border-color, var(--bt-line-2, rgba(255, 255, 255, 0.14)));
  background: var(--bt-card, color-mix(in srgb, var(--color-studio-panel, #1f1f1f) 94%, transparent));
  color: var(--bt-ink, var(--color-studio-ink, #f9fafb));
  transition: border-color 150ms ease;
}

.bt-qdock[data-attached="true"] .bt-qdock-panel {
  border-radius: 12px 12px 0 0;
  border-bottom: 0;
  background: color-mix(in srgb, var(--bt-card, var(--color-studio-panel, #1f1f1f)) 95%, var(--bt-ink, #fff) 3%);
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
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--bt-ink-3, var(--color-studio-muted, rgb(151, 157, 166)));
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
  padding: 2px 0;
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
  color: var(--bt-ink, var(--color-studio-ink, #f9fafb));
}

.bt-qdock-input {
  flex: 1 1 auto;
  min-width: 0;
  height: auto;
  min-height: 32px;
  padding: 5px 8px;
  line-height: 20px;
  resize: vertical;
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
  gap: 4px;
  flex: none;
}

.bt-qdock-steer {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--bt-ink-2, var(--color-studio-ink, #e5e7eb));
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.12s ease, color 0.12s ease;
}

.bt-qdock-steer:hover:not(:disabled) {
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
  color: var(--bt-ink, rgb(249, 250, 251));
}

.bt-qdock-steer:disabled {
  opacity: 0.4;
  cursor: not-allowed;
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

.bt-qdock-more-wrap {
  position: relative;
}

.bt-qdock-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 40;
  min-width: 136px;
  padding: 4px;
  border-radius: 10px;
  border: 0.5px solid var(--bt-line-2, rgba(255, 255, 255, 0.16));
  background: var(--bt-menu, var(--color-studio-panel, #22252b));
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
}

.bt-qdock-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--bt-ink, rgb(249, 250, 251));
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}

.bt-qdock-menu-item:hover {
  background: var(--bt-hover, rgba(255, 255, 255, 0.08));
}

.bt-qdock-menu-item .material-symbols-outlined {
  font-size: 15px;
  color: var(--bt-ink-3, var(--color-studio-muted, rgb(151, 157, 166)));
}
</style>
