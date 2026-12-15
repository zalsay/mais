<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'

const props = defineProps<{
  readonly src: string
  readonly alt: string
}>()

const emit = defineEmits<{
  close: []
}>()

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    emit('close')
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div
      class="dsh-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="props.alt || '图片预览'"
      @click.self="emit('close')"
    >
      <div class="dsh-lightbox-card">
        <div class="dsh-lightbox-head">
          <span class="dsh-lightbox-title">{{ props.alt || '图片预览' }}</span>
          <div class="dsh-lightbox-actions">
            <a
              v-if="!props.src.startsWith('data:')"
              :href="props.src"
              target="_blank"
              rel="noopener noreferrer"
              class="dsh-lightbox-link"
            >
              新标签页打开
            </a>
            <button type="button" class="dsh-lightbox-close" aria-label="关闭预览" @click="emit('close')">
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
            </button>
          </div>
        </div>
        <div class="dsh-lightbox-body" @click.self="emit('close')">
          <img :src="props.src" :alt="props.alt || '图片'" class="dsh-lightbox-img" />
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.dsh-lightbox-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.78);
  backdrop-filter: blur(4px);
}

.dsh-lightbox-card {
  max-width: min(94vw, 1120px);
  max-height: 92vh;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 14px;
  background: rgb(24, 24, 27);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
}

.dsh-lightbox-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.dsh-lightbox-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
  color: rgb(244, 244, 245);
}

.dsh-lightbox-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.dsh-lightbox-link {
  font-size: 12px;
  color: var(--color-studio-accent, #679efe);
  text-decoration: none;
}

.dsh-lightbox-link:hover {
  text-decoration: underline;
}

.dsh-lightbox-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: rgb(228, 228, 231);
  cursor: pointer;
}

.dsh-lightbox-close:hover {
  background: rgba(255, 255, 255, 0.14);
}

.dsh-lightbox-body {
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
}

.dsh-lightbox-img {
  max-width: min(90vw, 1080px);
  max-height: calc(92vh - 70px);
  object-fit: contain;
  border-radius: 8px;
}
</style>
