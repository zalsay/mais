<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId, watch } from 'vue'

export type AvatarMood = 'idle' | 'running' | 'pending' | 'error'

const props = withDefaults(defineProps<{
  mood?: AvatarMood
  size?: number
  interactive?: boolean
}>(), {
  mood: 'idle',
  size: 48,
  interactive: true,
})

const uid = useId()
const auroraId = `mais-aurora-${uid}`
const glowId = `mais-bg-glow-${uid}`

const isHappy = ref(false)
const starAngle = ref(0)
let happyTimer: ReturnType<typeof setTimeout> | undefined
let starTimer: ReturnType<typeof setTimeout> | undefined

const SPIN_STEPS = [90, 180, -90, 270, 360] as const

function scheduleStarSpin(): void {
  if (starTimer) clearTimeout(starTimer)
  const delay = props.mood === 'running'
    ? 900 + Math.random() * 1400
    : 1600 + Math.random() * 3400
  starTimer = setTimeout(() => {
    const step = SPIN_STEPS[Math.floor(Math.random() * SPIN_STEPS.length)]!
    starAngle.value += step
    scheduleStarSpin()
  }, delay)
}

const rimGradient = computed(() => {
  switch (props.mood) {
    case 'running':
      return 'conic-gradient(from 180deg at 50% 50%, var(--color-studio-accent), var(--studio-code-inline-text), var(--color-studio-accent))'
    case 'pending':
      return 'linear-gradient(135deg, rgba(251, 191, 36, 0.25), #FBBF24 55%, #F59E0B)'
    case 'error':
      return 'linear-gradient(135deg, rgba(251, 113, 133, 0.25), #FB7185 55%, #F43F5E)'
    default:
      return 'linear-gradient(145deg, var(--studio-glass-border) 0%, var(--color-studio-accent-soft) 50%, var(--color-studio-accent) 100%)'
  }
})

function triggerHappyBounce(): void {
  if (!props.interactive) return
  isHappy.value = true
  starAngle.value += 180
  if (happyTimer) clearTimeout(happyTimer)
  happyTimer = setTimeout(() => {
    isHappy.value = false
  }, 550)
}

watch(() => props.mood, () => {
  scheduleStarSpin()
})

onMounted(() => {
  scheduleStarSpin()
})

onUnmounted(() => {
  if (happyTimer) clearTimeout(happyTimer)
  if (starTimer) clearTimeout(starTimer)
})
</script>

<template>
  <div
    class="avatar-squircle relative inline-flex items-center justify-center select-none shrink-0"
    :class="[
      `mood-${mood}`,
      { 'is-happy': isHappy, 'cursor-pointer': interactive },
    ]"
    :style="{ width: `${size}px`, height: `${size}px` }"
    @click="triggerHappyBounce"
  >
    <!-- Original Dynamic Iridescent Rim Border -->
    <div
      class="avatar-rim absolute inset-0 rounded-[26%] p-[1.5px]"
      :style="{ background: rimGradient }"
    >
      <div class="w-full h-full rounded-[24%] bg-studio-bg" />
    </div>

    <!-- Ambient Inner Glow -->
    <div
      class="avatar-inner-glow absolute inset-[2px] rounded-[24%] pointer-events-none"
    />

    <!-- Theme-Aware Mais Logo Artwork -->
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 320 320"
      class="mais-logo relative z-10 w-[92%] h-[92%] overflow-visible"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient :id="auroraId" x1="48" y1="36" x2="272" y2="284" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="var(--studio-code-inline-text, #9395DD)" />
          <stop offset="55%" stop-color="var(--color-studio-accent, #6567CE)" />
          <stop offset="100%" stop-color="var(--studio-code-inline-text, #9395DD)" />
        </linearGradient>
        <radialGradient :id="glowId" cx="50%" cy="42%" r="55%">
          <stop offset="0%" stop-color="var(--color-studio-accent, #6567CE)" stop-opacity="0.18" />
          <stop offset="100%" stop-color="var(--color-studio-bg, #0F0F0F)" stop-opacity="0" />
        </radialGradient>
      </defs>

      <!-- Subtle Theme Glow Backdrop -->
      <rect x="16" y="16" width="288" height="288" rx="54" :fill="`url(#${glowId})`" />

      <!-- Cartoonish OK Hand Gesture with Smooth Circular Bottom Arc -->
      <g :stroke="`url(#${auroraId})`" stroke-width="10" stroke-linecap="round" stroke-linejoin="round">
        <path d="M 144 128 L 140 74 C 139 58 165 57 166 73 L 167 125" />
        <path d="M 167 125 L 177 82 C 180 67 204 72 200 88 L 188 134" />
        <path d="M 188 134 L 203 106 C 210 93 230 102 223 116 L 209 148 C 204 184 182 206 154 206 C 122 206 98 184 96 152 C 94 126 116 112 138 122 C 141 124 143 126 144 128" />
        <circle cx="122" cy="148" r="15" />
      </g>

      <!-- Enlarged Sparkle Accent with Irregular Rotation -->
      <g transform="translate(78, 96)">
        <g class="mais-sparkle" :style="{ transform: `rotate(${starAngle}deg)` }">
          <path
            d="M 0 -22 L 6.5 -6.5 L 22 0 L 6.5 6.5 L 0 22 L -6.5 6.5 L -22 0 L -6.5 -6.5 Z"
            fill="var(--studio-code-inline-text, #9395DD)"
            opacity="0.95"
          />
        </g>
      </g>

      <!-- Brand Wordmark: Mais -->
      <text
        x="160"
        y="266"
        text-anchor="middle"
        fill="var(--color-studio-ink, #EFF1F2)"
        font-family="'DM Sans', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif"
        font-size="38"
        font-weight="700"
        letter-spacing="2"
      >
        Mais
      </text>
    </svg>

    <!-- Status Indicator Dot -->
    <span
      v-if="mood === 'running'"
      class="absolute -bottom-0.5 -right-0.5 z-20 flex h-3 w-3"
    >
      <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-studio-accent opacity-75" />
      <span class="relative inline-flex rounded-full h-3 w-3 bg-studio-accent border-2 border-studio-panel" />
    </span>
    <span
      v-else-if="mood === 'pending'"
      class="absolute -bottom-0.5 -right-0.5 z-20 h-3 w-3 rounded-full bg-amber-400 border-2 border-studio-panel"
    />
    <span
      v-else-if="mood === 'error'"
      class="absolute -bottom-0.5 -right-0.5 z-20 h-3 w-3 rounded-full bg-rose-400 border-2 border-studio-panel"
    />
  </div>
</template>

<style scoped>
.avatar-inner-glow {
  background: radial-gradient(circle at 50% 35%, var(--color-studio-accent-soft, rgba(101, 103, 206, 0.14)), transparent 78%);
}

.mais-logo {
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

.mais-sparkle {
  transform-origin: 0 0;
  transition: transform 650ms cubic-bezier(0.34, 1.56, 0.64, 1);
}

.avatar-squircle:hover .mais-logo {
  transform: scale(1.05);
}

.mood-running .avatar-rim {
  filter: drop-shadow(0 0 8px var(--color-studio-accent));
}

.mood-pending .avatar-rim {
  filter: drop-shadow(0 0 8px rgba(251, 191, 36, 0.4));
}

.mood-error .avatar-rim {
  filter: drop-shadow(0 0 8px rgba(251, 113, 133, 0.45));
}

.is-happy .mais-logo {
  animation: logo-happy 0.55s cubic-bezier(0.34, 1.56, 0.64, 1);
}

@keyframes logo-happy {
  0% { transform: scale(1); }
  35% { transform: scale(1.08, 0.94); }
  70% { transform: scale(0.96, 1.05); }
  100% { transform: scale(1); }
}
</style>
