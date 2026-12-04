<script setup lang="ts">
import { computed, useId } from 'vue'
import type { SessionStatusCategory } from '../types.js'
import { resolveBotColor, resolveBotShape } from '../utils/botCatalog.js'

const props = withDefaults(defineProps<{
  size?: number
  status?: SessionStatusCategory
  running?: boolean
  shape?: string
  color?: string
}>(), {
  size: 22,
  running: false,
})

const effectiveStatus = computed<SessionStatusCategory>(() => (
  props.status ?? (props.running ? 'running' : 'idle')
))

const resolvedShape = computed(() => resolveBotShape(props.shape))
const resolvedColor = computed(() => resolveBotColor(props.color))

const uid = useId()
const maskId = `bot-mask-${uid}`
const gradId = `bot-grad-${uid}`

const bodyFill = computed(() => {
  if (resolvedColor.value.gradientStops) return `url(#${gradId})`
  if (resolvedColor.value.hex) return resolvedColor.value.hex
  return 'currentColor'
})
</script>

<template>
  <svg
    viewBox="0 0 100 100"
    :style="{ width: `${size}px`, height: `${size}px` }"
    class="shrink-0"
    :class="[`bot-${effectiveStatus}`, resolvedShape.id !== 'bot' ? 'bot-character' : 'bot-capsule']"
    :data-status="effectiveStatus"
    :data-shape="resolvedShape.id"
    fill="none"
    aria-hidden="true"
  >
    <defs>
      <linearGradient
        v-if="resolvedColor.gradientStops"
        :id="gradId"
        gradientUnits="userSpaceOnUse"
        x1="18"
        y1="10"
        x2="78"
        y2="92"
      >
        <stop
          v-for="[offset, stopColor] in resolvedColor.gradientStops"
          :key="offset"
          :offset="offset"
          :stop-color="stopColor"
        />
      </linearGradient>
      <mask :id="maskId" maskUnits="userSpaceOnUse" x="-50" y="-50" width="200" height="200">
        <rect x="-50" y="-50" width="200" height="200" fill="white" />
        <g v-if="resolvedShape.eyes" class="bot-eyes">
          <g
            v-for="([cx, cy, w, h, tilt], idx) in resolvedShape.eyes"
            :key="idx"
            :transform="`translate(${cx} ${cy}) rotate(${tilt})`"
          >
            <rect
              class="bot-eye bot-eye-capsule"
              :x="-w / 2"
              :y="-h / 2"
              :width="w"
              :height="h"
              :rx="w / 2"
              fill="black"
            />
          </g>
        </g>
        <g v-else class="bot-eyes">
          <circle class="bot-eye bot-eye-left" cx="41" cy="50" r="5.2" fill="black" />
          <circle class="bot-eye bot-eye-right" cx="59" cy="49.5" r="5.2" fill="black" />
        </g>
      </mask>
    </defs>
    <g class="bot-head">
      <g v-if="resolvedShape.body" :mask="`url(#${maskId})`" fill-rule="evenodd">
        <path :d="resolvedShape.body" :fill="bodyFill" />
        <path
          v-for="([d, fill, opacity], idx) in resolvedShape.paints ?? []"
          :key="idx"
          :d="d"
          :fill="fill"
          :fill-opacity="opacity"
        />
      </g>
      <rect
        v-else
        x="13"
        y="25"
        width="74"
        height="50"
        rx="25"
        :fill="bodyFill"
        :mask="`url(#${maskId})`"
      />
    </g>
  </svg>
</template>

<style scoped>
.bot-head,
.bot-eyes {
  transform-origin: 50px 50px;
}

.bot-eye-left {
  transform-origin: 41px 50px;
}

.bot-eye-right {
  transform-origin: 59px 49.5px;
}

.bot-eye-capsule {
  transform-origin: 0px 0px;
}

/* 1. 运行中：轻快上下浮动 + 左右巡视眨眼 */
.bot-running .bot-head {
  animation: bot-head-running 1.4s ease-in-out infinite;
}

.bot-running .bot-eyes {
  animation: bot-eyes-running 2.8s ease-in-out infinite;
}

.bot-running .bot-eye {
  animation: bot-eye-blink-running 2.8s ease-in-out infinite;
}

/* 2. 待确认：好奇歪头 + 眨眼等待 */
.bot-pending .bot-head {
  transform-origin: 50px 56px;
  animation: bot-head-pending 2.6s ease-in-out infinite;
}

.bot-pending .bot-eyes {
  animation: bot-eyes-pending 2.6s ease-in-out infinite;
}

.bot-pending .bot-eye {
  animation: bot-eye-pending 2.6s ease-in-out infinite;
}

/* 3. 需处理：急促摇晃警示 + 惊慌眨眼 */
.bot-error .bot-head {
  animation: bot-head-error 2.1s cubic-bezier(0.36, 0.07, 0.19, 0.97) infinite;
}

.bot-error .bot-eye {
  animation: bot-eye-error 2.1s ease-in-out infinite;
}

@keyframes bot-head-running {
  0%, 100% { transform: translateY(1px) rotate(0deg) scale(1); }
  25% { transform: translateY(-5.5px) rotate(-2.5deg) scale(1.02, 0.99); }
  50% { transform: translateY(1.5px) rotate(0deg) scale(0.99, 1.01); }
  75% { transform: translateY(-5.5px) rotate(2.5deg) scale(1.02, 0.99); }
}

@keyframes bot-eyes-running {
  0%, 100% { transform: translateX(0); }
  18%, 34% { transform: translateX(-4.5px); }
  52%, 68% { transform: translateX(4.5px); }
  82% { transform: translateX(0); }
}

@keyframes bot-eye-blink-running {
  0%, 80%, 92%, 100% { transform: scaleY(1); }
  86% { transform: scaleY(0.15); }
}

@keyframes bot-head-pending {
  0%, 100% { transform: rotate(0deg) translateY(0); }
  20%, 52% { transform: rotate(-11deg) translateY(-2.5px); }
  74% { transform: rotate(3deg) translateY(-1.5px); }
  88% { transform: rotate(0deg) translateY(0); }
}

@keyframes bot-eyes-pending {
  0%, 100% { transform: translate(0, 0); }
  20%, 52% { transform: translate(-2px, -2.5px); }
  74% { transform: translate(1.5px, -1px); }
  88% { transform: translate(0, 0); }
}

@keyframes bot-eye-pending {
  0%, 28%, 48%, 100% { transform: scale(1); }
  22% { transform: scale(1.15); }
  36% { transform: scale(1.05, 0.16); }
  42% { transform: scale(1.15); }
}

@keyframes bot-head-error {
  0% { transform: translateX(0) rotate(0deg) scale(1); }
  7% { transform: translateX(-6px) rotate(-5deg); }
  14% { transform: translateX(6px) rotate(5deg); }
  21% { transform: translateX(-5px) rotate(-4deg); }
  28% { transform: translateX(5px) rotate(4deg); }
  35% { transform: translateX(-3px) rotate(-2deg); }
  42% { transform: translateX(0) rotate(0deg) scale(1.04); }
  68% { transform: translateX(0) rotate(0deg) scale(1.05); }
  100% { transform: translateX(0) rotate(0deg) scale(1); }
}

@keyframes bot-eye-error {
  0%, 100% { transform: scale(1, 1); }
  8%, 22%, 34% { transform: scale(1.12, 0.25); }
  15%, 28% { transform: scale(1.16, 0.7); }
  44%, 72% { transform: scale(1.18, 1.18); }
}

@media (prefers-reduced-motion: reduce) {
  .bot-head,
  .bot-eyes,
  .bot-eye {
    animation: none !important;
  }
}
</style>
