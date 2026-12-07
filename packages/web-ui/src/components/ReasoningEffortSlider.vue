<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ReasoningEffort } from '@dsh-hub/protocol'
import { serverThemeStyle } from '../utils/botCatalog.js'
import {
  DEFAULT_REASONING_EFFORT,
  normalizeReasoningEffort,
  REASONING_EFFORT_LEVELS,
} from '../utils/reasoningEffort.js'

const EFFORT_LABELS: Readonly<Record<ReasoningEffort, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
}

const props = withDefaults(defineProps<{
  modelValue?: ReasoningEffort | string | null
  modelLabel?: string
  interactiveModel?: boolean
  disabled?: boolean
  modelDisabled?: boolean
  compact?: boolean
  label?: string
  accentColor?: string | null
}>(), {
  modelValue: DEFAULT_REASONING_EFFORT,
  modelLabel: '',
  interactiveModel: false,
  disabled: false,
  modelDisabled: false,
  compact: false,
  label: '思考深度',
  accentColor: undefined,
})

const emit = defineEmits<{
  'update:modelValue': [value: ReasoningEffort]
  openModels: []
}>()

const trackEl = ref<HTMLElement | null>(null)
const isDragging = ref(false)
const dragFraction = ref<number | null>(null)

const committedEffort = computed<ReasoningEffort>(() => normalizeReasoningEffort(props.modelValue))
const draftEffort = ref<ReasoningEffort>(committedEffort.value)

watch(committedEffort, (next) => {
  if (!isDragging.value) {
    draftEffort.value = next
  }
})

const draftIndex = computed(() => {
  const idx = REASONING_EFFORT_LEVELS.indexOf(draftEffort.value)
  return idx >= 0 ? idx : 1
})

const activeFraction = computed(() => {
  if (dragFraction.value !== null) return dragFraction.value
  return draftIndex.value / (REASONING_EFFORT_LEVELS.length - 1)
})

const draftLevelLabel = computed(() => EFFORT_LABELS[draftEffort.value] ?? '中')
const themeStyle = computed(() => serverThemeStyle(props.accentColor))

const thumbLeftCss = computed(() => `calc(${activeFraction.value} * (100% - var(--re-thumb-size)))`)
const fillWidthCss = computed(() => `calc(var(--re-thumb-size) + ${activeFraction.value} * (100% - var(--re-thumb-size)))`)

function dotLeftCss(index: number): string {
  const frac = index / (REASONING_EFFORT_LEVELS.length - 1)
  return `calc(var(--re-thumb-size) * 0.5 + ${frac} * (100% - var(--re-thumb-size)))`
}

function levelFromIndex(raw: unknown): ReasoningEffort {
  const idx = Math.min(
    REASONING_EFFORT_LEVELS.length - 1,
    Math.max(0, Math.round(Number(raw))),
  )
  return REASONING_EFFORT_LEVELS[idx] ?? DEFAULT_REASONING_EFFORT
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

function commitEffort(effort: ReasoningEffort): void {
  if (props.disabled) return
  draftEffort.value = effort
  if (effort !== props.modelValue) {
    emit('update:modelValue', effort)
  }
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
  draftEffort.value = levelFromIndex(frac * (REASONING_EFFORT_LEVELS.length - 1))
}

function onTrackPointerMove(event: PointerEvent): void {
  if (!isDragging.value || props.disabled) return
  const frac = fractionFromClientX(event.clientX)
  dragFraction.value = frac
  draftEffort.value = levelFromIndex(frac * (REASONING_EFFORT_LEVELS.length - 1))
}

function onTrackPointerEnd(event: PointerEvent): void {
  if (!isDragging.value) return
  const frac = fractionFromClientX(event.clientX)
  const target = levelFromIndex(frac * (REASONING_EFFORT_LEVELS.length - 1))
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
  draftEffort.value = levelFromIndex(target.value)
}

function onRangeChange(event: Event): void {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  commitEffort(levelFromIndex(target.value))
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
        v-for="(level, idx) in REASONING_EFFORT_LEVELS"
        :key="level"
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
        max="3"
        step="1"
        :value="draftIndex"
        :disabled="disabled"
        :aria-label="label"
        :aria-valuetext="`${draftLevelLabel} (${draftEffort})`"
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

.re-card--disabled {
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
