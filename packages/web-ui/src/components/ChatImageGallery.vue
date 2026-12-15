<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ChatAttachmentItem } from '../types.js'
import ImageLightbox from './ImageLightbox.vue'

const props = withDefaults(defineProps<{
  readonly images: readonly ChatAttachmentItem[]
  readonly compact?: boolean
}>(), {
  compact: false,
})

interface DisplayImage {
  readonly key: string
  readonly src: string
  readonly name: string
}

const failedKeys = ref<Record<string, boolean>>({})
const retrySeeds = ref<Record<string, number>>({})
const lightbox = ref<DisplayImage | null>(null)

const displayImages = computed<DisplayImage[]>(() => {
  const result: DisplayImage[] = []
  for (let i = 0; i < props.images.length; i++) {
    const att = props.images[i]!
    if (att.kind !== 'image' || !att.previewUrl) continue
    const baseKey = att.previewUrl || att.attachmentRef?.attachmentId || att.filePath || `${att.name}-${i}`
    const seed = retrySeeds.value[baseKey] ?? 0
    let src = att.previewUrl
    if (seed > 0 && !src.startsWith('data:')) {
      const joiner = src.includes('?') ? '&' : '?'
      src = `${src}${joiner}_r=${seed}`
    }
    result.push({ key: baseKey, src, name: att.name || '图片' })
  }
  return result
})

const fallbackLabels = computed(() => props.images.filter(att => att.kind === 'image' && !att.previewUrl))

function onImageError(key: string): void {
  failedKeys.value = { ...failedKeys.value, [key]: true }
}

function retryImage(key: string): void {
  const nextFailed = { ...failedKeys.value }
  delete nextFailed[key]
  failedKeys.value = nextFailed
  retrySeeds.value = { ...retrySeeds.value, [key]: (retrySeeds.value[key] ?? 0) + 1 }
}

function openLightbox(item: DisplayImage): void {
  if (failedKeys.value[item.key]) return
  lightbox.value = item
}
</script>

<template>
  <div
    v-if="displayImages.length > 0 || fallbackLabels.length > 0"
    class="dsh-img-gallery"
    :class="{ 'is-compact': compact, 'is-single': !compact && displayImages.length === 1 && fallbackLabels.length === 0 }"
  >
    <div v-for="item in displayImages" :key="item.key" class="dsh-img-card">
      <button
        v-if="failedKeys[item.key]"
        type="button"
        class="dsh-img-error"
        @click="retryImage(item.key)"
      >
        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">broken_image</span>
        <span>图片加载失败，点击重试</span>
      </button>
      <button
        v-else
        type="button"
        class="dsh-img-btn"
        :title="item.name"
        :aria-label="`查看大图：${item.name}`"
        @click="openLightbox(item)"
      >
        <img
          :src="item.src"
          :alt="item.name"
          class="dsh-img-thumb"
          loading="lazy"
          @error="onImageError(item.key)"
        />
      </button>
    </div>

    <span v-for="(att, idx) in fallbackLabels" :key="`fallback-${idx}-${att.name}`" class="dsh-img-pill">
      <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">image</span>
      <span>{{ att.name }}</span>
    </span>

    <ImageLightbox
      v-if="lightbox"
      :src="lightbox.src"
      :alt="lightbox.name"
      @close="lightbox = null"
    />
  </div>
</template>

<style scoped>
.dsh-img-gallery {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: flex-start;
}

.dsh-img-card {
  max-width: 100%;
}

.dsh-img-btn {
  display: block;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px;
  overflow: hidden;
  background: rgba(0, 0, 0, 0.24);
  cursor: zoom-in;
  transition: border-color 0.15s ease, transform 0.15s ease;
}

.dsh-img-btn:hover {
  border-color: rgba(103, 158, 254, 0.55);
}

.dsh-img-thumb {
  display: block;
  width: 132px;
  height: 132px;
  object-fit: cover;
}

.dsh-img-gallery.is-single .dsh-img-thumb {
  width: auto;
  height: auto;
  max-width: min(100%, 360px);
  max-height: 300px;
  object-fit: contain;
}

.dsh-img-gallery.is-compact .dsh-img-thumb {
  width: 88px;
  height: 88px;
  object-fit: cover;
}

.dsh-img-error {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px dashed rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.04);
  color: var(--studio-muted, #9aa0a6);
  font-size: 12px;
  cursor: pointer;
}

.dsh-img-error:hover {
  color: var(--studio-ink, #f9fafb);
  border-color: rgba(255, 255, 255, 0.36);
}

.dsh-img-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  font-size: 12px;
}
</style>
