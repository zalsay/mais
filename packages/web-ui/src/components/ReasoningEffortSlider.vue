<script setup lang="ts" generic="Effort extends string | null = ReasoningEffort">
import { computed, ref, watch } from 'vue'
import type { ReasoningEffort } from '@dsh-hub/protocol'
import { serverThemeStyle } from '../utils/botCatalog.js'
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_LEVELS,
} from '../utils/reasoningEffort.js'

const EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
}

const BUILTIN_EFFORTS = REASONING_EFFORT_LEVELS.map(id => ({ id, name: EFFORT_LABELS[id] }))

const props = withDefaults(defineProps<{
  modelValue?: Effort
  efforts?: readonly { readonly id: Effort; readonly name: string }[]
  modelLabel?: string
  interactiveModel?: boolean
  disabled?: boolean
  modelDisabled?: boolean
  compact?: boolean
  label?: string
  accentColor?: string | null
}>(), {
  modelLabel: '',
  interactiveModel: false,
  disabled: false,
  modelDisabled: false,
  compact: false,
  label: '思考深度',
  accentColor: undefined,
})

const emit = defineEmits<{
  'update:modelValue': [value: Effort | ReasoningEffort]
  openModels: []
}>()

const trackEl = ref<HTMLElement | null>(null)
const isDragging = ref(false)
const dragFraction = ref<number | null>(null)

// Existing callers use the built-in ReasoningEffort choices; native models pass their catalog choices.
const levels = computed(() => props.efforts ?? BUILTIN_EFFORTS)
const maxIndex = computed(() => Math.max(1, levels.value.length - 1))
const committedIndex = computed(() => {
  const index = levels.value.findIndex(level => level.id === props.modelValue)
  if (index >= 0) return index
  return props.efforts ? 0 : BUILTIN_EFFORTS.findIndex(level => level.id === DEFAULT_REASONING_EFFORT)
})
const draftIndex = ref(committedIndex.value)

watch([committedIndex, () => props.disabled], ([next]) => {
  if (!isDragging.value) draftIndex.value = next
})

const activeFraction = computed(() => dragFraction.value ?? draftIndex.value / maxIndex.value)
const draftLevelLabel = computed(() => levels.value[draftIndex.value]?.name ?? '')
const themeStyle = computed(() => serverThemeStyle(props.accentColor))

const thumbLeftCss = computed(() => `calc(${activeFraction.value} * (100% - var(--re-thumb-size)))`)
const fillWidthCss = computed(() => `calc(var(--re-thumb-size) + ${activeFraction.value} * (100% - var(--re-thumb-size)))`)

function dotLeftCss(index: number): string {
  const frac = index / maxIndex.value
  return `calc(var(--re-thumb-size) * 0.5 + ${frac} * (100% - var(--re-thumb-size)))`
}

function sliderIndex(raw: number): number {
  return Math.min(levels.value.length - 1, Math.max(0, Math.round(raw)))
}

function fractionFromClientX(clientX: number): number {
  const el = trackEl.value
  if (!el) return activeFraction.value
  const rect = el.getBoundingClientRect()
  const thumbD = rect.height || 30
  const usable = Math.max(1, rect.width - thumbD)
  const raw = (clientX - (rect.left + thumbD / 2)) / usable
  return Math.min(1, Math.max(0, raw))
}

function commitEffort(index: number): void {
  if (props.disabled) return
  const level = levels.value[index]
  if (!level) return
  draftIndex.value = index
  if (level.id !== props.modelValue) emit('update:modelValue', level.id)
}

function onTrackPointerDown(event: PointerEvent): void {
  if (props.disabled) return
  const el = trackEl.value
  if (!el) return
  isDragging.value = true
  try {
    el.setPointerCapture?.(event.pointerId)
  } catch {
    // Pointer capture may not be supported in synthetic test environments.
  }
  const frac = fractionFromClientX(event.clientX)
  dragFraction.value = frac
  draftIndex.value = sliderIndex(frac * maxIndex.value)
}

function onTrackPointerMove(event: PointerEvent): void {
  if (!isDragging.value || props.disabled) return
  const frac = fractionFromClientX(event.clientX)
  dragFraction.value = frac
  draftIndex.value = sliderIndex(frac * maxIndex.value)
}

function onTrackPointerEnd(event: PointerEvent): void {
  if (!isDragging.value) return
  const frac = fractionFromClientX(event.clientX)
  const target = sliderIndex(frac * maxIndex.value)
  isDragging.value = false
  dragFraction.value = null
  try {
    trackEl.value?.releasePointerCapture?.(event.pointerId)
  } catch {
    // Ignore release errors when pointer was already released.
  }
  commitEffort(target)
}

function onRangeInput(event: Event): void {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  draftIndex.value = sliderIndex(Number(target.value))
}

function onRangeChange(event: Event): void {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  commitEffort(sliderIndex(Number(target.value)))
}
</script>

<template>
  <div
    class="re-card"
    :class="{
      're-card--compact': compact,
      're-card--disabled': disabled,
      're-card--interactive': interactiveModel,
    }"
    :style="themeStyle"
    @pointerdown.stop
    @mousedown.stop
    @click.stop
  >
    <div v-if="interactiveModel" class="re-head re-head--centered">
      <div class="re-level">{{ draftLevelLabel }}</div>
      <button
        type="button"
        class="re-model-trigger"
        :disabled="modelDisabled"
        aria-label="选择模型"
        @mousedown.prevent
        @click.stop="emit('openModels')"
      >
        <span class="re-model-name">{{ modelLabel || '选择模型' }}</span>
        <span aria-hidden="true" class="material-symbols-outlined re-model-chevron">chevron_right</span>
      </button>
    </div>

    <div v-else class="re-head re-head--inline">
      <span class="re-inline-label">{{ label }}</span>
      <span class="re-inline-level">{{ draftLevelLabel }}</span>
    </div>

    <div
      ref="trackEl"
      class="re-track"
      :class="{ 'is-dragging': isDragging }"
      @pointerdown="onTrackPointerDown"
      @pointermove="onTrackPointerMove"
      @pointerup="onTrackPointerEnd"
      @pointercancel="onTrackPointerEnd"
    >
      <div class="re-track-fill" :style="{ width: fillWidthCss }" />

      <span
        v-for="(level, idx) in levels"
        :key="level.id ?? ''"
        aria-hidden="true"
        class="re-track-dot"
        :class="{
          'is-filled': idx <= draftIndex,
          'is-current': idx === draftIndex,
        }"
        :style="{ left: dotLeftCss(idx) }"
      />

      <div
        aria-hidden="true"
        class="re-thumb"
        :style="{ left: thumbLeftCss }"
      />

      <input
        type="range"
        min="0"
        :max="levels.length - 1"
        step="1"
        :value="draftIndex"
        :disabled="disabled"
        :aria-label="label"
        :aria-valuetext="draftLevelLabel"
        class="re-sr-range"
        @input="onRangeInput"
        @change="onRangeChange"
      />
    </div>
  </div>
</template>

<style scoped>
.re-card {
  --re-accent: var(--bt-accent, var(--color-studio-accent, #6567ce));
  --re-thumb-size: 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  user-select: none;
}

.re-card--compact {
  --re-thumb-size: 20px;
  gap: 8px;
}

@media (max-width: 767px) {
  .re-card--interactive {
    --re-thumb-size: 28px;
    gap: 14px;
  }
}

.re-card--disabled .re-track,
.re-card--disabled .re-level,
.re-card--disabled .re-head--inline {
  opacity: 0.55;
}

.re-head--centered {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding-inline: 40px;
  text-align: center;
}

.re-level {
  font-size: 16px;
  line-height: 22px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--re-accent);
}

.re-model-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  max-width: 100%;
  padding: 2px 8px;
  border-radius: 999px;
  border: 0;
  background: transparent;
  color: color-mix(in srgb, var(--bt-ink, var(--color-studio-ink, #eff1f2)) 72%, transparent);
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  transition: color 140ms ease, background-color 140ms ease;
}

.re-model-trigger:hover:not(:disabled) {
  color: var(--bt-ink, var(--color-studio-ink, #eff1f2));
  background: color-mix(in srgb, var(--bt-ink, var(--color-studio-ink, #eff1f2)) 7%, transparent);
}

.re-model-trigger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.re-model-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 210px;
}

.re-model-chevron {
  font-size: 15px !important;
  flex: none;
  opacity: 0.72;
}

.re-head--inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.re-inline-label {
  font-size: 12px;
  font-weight: 500;
  color: color-mix(in srgb, var(--bt-ink, var(--color-studio-ink, #eff1f2)) 78%, transparent);
}

.re-inline-level {
  font-size: 12px;
  font-weight: 600;
  color: var(--re-accent);
}

.re-track {
  position: relative;
  width: 100%;
  height: var(--re-thumb-size);
  border-radius: 9999px;
  background: color-mix(in srgb, var(--bt-ink, #ffffff) 11%, transparent);
  cursor: pointer;
  touch-action: none;
  overflow: hidden;
}

:global(:root[data-theme="light"]) .re-track {
  background: rgba(20, 20, 20, 0.08);
}

.re-card--disabled .re-track {
  cursor: not-allowed;
}

.re-track-fill {
  position: absolute;
  top: 0;
  left: 0;
  bottom: 0;
  border-radius: 9999px;
  background: var(--re-accent);
  transition: width 150ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
}

.re-track.is-dragging .re-track-fill {
  transition: none;
}

.re-track-dot {
  position: absolute;
  top: 50%;
  width: 4px;
  height: 4px;
  border-radius: 9999px;
  transform: translate(-50%, -50%);
  background: color-mix(in srgb, var(--bt-ink, #ffffff) 32%, transparent);
  transition: opacity 120ms ease, background-color 140ms ease;
  pointer-events: none;
}

:global(:root[data-theme="light"]) .re-track-dot {
  background: rgba(20, 20, 20, 0.24);
}

.re-track-dot.is-filled {
  background: rgba(0, 0, 0, 0.36);
}

.re-track-dot.is-current {
  opacity: 0;
}

.re-thumb {
  position: absolute;
  top: 0;
  width: var(--re-thumb-size);
  height: var(--re-thumb-size);
  border-radius: 9999px;
  background: #ffffff;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.34), 0 0 0 1px rgba(0, 0, 0, 0.06);
  transition: left 150ms cubic-bezier(0.22, 1, 0.36, 1), transform 120ms ease;
  pointer-events: none;
}

.re-track.is-dragging .re-thumb {
  transition: transform 120ms ease;
  transform: scale(0.96);
}

.re-sr-range {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  pointer-events: none;
}
</style>
