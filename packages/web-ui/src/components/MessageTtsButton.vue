<script setup lang="ts">
import { computed, onBeforeUnmount } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import { stopTtsPlayback, toggleTtsPlayback, useTtsPlayback } from '../utils/ttsPlayback.js'

const props = defineProps<{
  messageKey: string
  text: string
}>()

const store = useHubStore()
const { activeKey, errorKey, busy, playing, errorText } = useTtsPlayback()

const isActive = computed(() => activeKey.value === props.messageKey && (busy.value || playing.value))
const hasError = computed(() => !isActive.value && errorKey.value === props.messageKey && Boolean(errorText.value))

const icon = computed(() => {
  if (isActive.value) return busy.value ? 'progress_activity' : 'stop_circle'
  if (hasError.value) return 'volume_off'
  return 'volume_up'
})

const label = computed(() => {
  if (busy.value && isActive.value) return '正在合成语音…'
  if (isActive.value) return '停止朗读'
  if (hasError.value) return errorText.value
  return '语音朗读（流式 TTS）'
})

function onClick(): void {
  void toggleTtsPlayback(props.messageKey, props.text, store.hubBaseUrl, store.webToken)
}

onBeforeUnmount(() => {
  if (isActive.value) stopTtsPlayback()
})
</script>

<template>
  <button
    type="button"
    class="tts-btn"
    :class="{ 'tts-btn--active': isActive, 'tts-btn--error': hasError }"
    :aria-label="label"
    :title="label"
    @click.stop="onClick"
  >
    <span aria-hidden="true" class="material-symbols-outlined tts-icon" :class="{ 'motion-safe:animate-spin': busy && isActive }">{{ icon }}</span>
  </button>
</template>

<style scoped>
.tts-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  opacity: 0.82;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease, opacity 0.12s ease;
}

.tts-btn:hover {
  background: rgba(148, 163, 184, 0.16);
  opacity: 1;
}

.tts-btn--active {
  color: var(--color-studio-accent, #34d399);
  opacity: 1;
}

.tts-btn--error {
  color: #f59e0b;
  opacity: 1;
}

.tts-icon {
  font-size: 16px;
}
</style>
