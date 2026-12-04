<script setup lang="ts">
withDefaults(defineProps<{
  label?: string
}>(), {
  label: 'Mais Bot 正在思考…',
})
</script>

<template>
  <div class="mais-thinking-wrap" role="status" aria-live="polite">
    <div class="mais-thinking-halo" aria-hidden="true">
      <div class="mais-thinking-conic" />
    </div>
    <div class="mais-thinking-pill">
      <div class="mais-thinking-conic" aria-hidden="true" />
      <div class="mais-thinking-body">
        <span class="mais-thinking-dots" aria-hidden="true">
          <span class="mais-thinking-dot" />
          <span class="mais-thinking-dot" />
          <span class="mais-thinking-dot" />
        </span>
        <span class="mais-thinking-text">{{ label }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mais-thinking-wrap {
  position: relative;
  display: inline-flex;
  max-width: 100%;
  border-radius: 999px;
}

.mais-thinking-halo {
  position: absolute;
  inset: -1px;
  border-radius: 999px;
  overflow: hidden;
  filter: blur(7px);
  opacity: 0.42;
  pointer-events: none;
}

.mais-thinking-pill {
  position: relative;
  z-index: 1;
  display: inline-flex;
  max-width: 100%;
  padding: 1.5px;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.08);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.28);
}

:global(html[data-theme="light"]) .mais-thinking-pill {
  background: rgba(15, 23, 42, 0.09);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.08);
}

.mais-thinking-conic {
  position: absolute;
  left: 50%;
  top: 50%;
  width: max(160%, 380px);
  aspect-ratio: 1;
  border-radius: 50%;
  background: conic-gradient(
    from 0deg,
    rgba(255, 255, 255, 0.06) 0deg,
    rgba(168, 85, 247, 0.9) 34deg,
    rgba(56, 189, 248, 0.98) 68deg,
    rgba(45, 212, 191, 0.92) 96deg,
    rgba(129, 140, 248, 0.85) 126deg,
    rgba(255, 255, 255, 0.06) 170deg,
    rgba(255, 255, 255, 0.05) 360deg
  );
  transform: translate(-50%, -50%) rotate(0deg);
  animation: maisAuroraOrbit 3.2s linear infinite;
  pointer-events: none;
}

.mais-thinking-body {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  max-width: 100%;
  min-width: 0;
  padding: 7px 15px;
  border-radius: 999px;
  background: linear-gradient(180deg, rgba(35, 37, 45, 0.97), rgba(20, 21, 27, 0.99));
  color: rgba(242, 244, 248, 0.92);
}

:global(html[data-theme="light"]) .mais-thinking-body {
  background: linear-gradient(180deg, rgba(249, 250, 253, 0.97), rgba(240, 242, 249, 0.99));
  color: rgba(20, 24, 34, 0.9);
}

.mais-thinking-dots {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.mais-thinking-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.45;
  animation: maisDotPulse 1.3s ease-in-out infinite;
}

.mais-thinking-dot:nth-child(2) {
  animation-delay: 0.18s;
}

.mais-thinking-dot:nth-child(3) {
  animation-delay: 0.36s;
}

.mais-thinking-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
}

@keyframes maisDotPulse {
  0%, 80%, 100% {
    opacity: 0.38;
    transform: scale(0.88);
  }
  40% {
    opacity: 0.96;
    transform: scale(1.12);
  }
}

@keyframes maisAuroraOrbit {
  from {
    transform: translate(-50%, -50%) rotate(0deg);
  }
  to {
    transform: translate(-50%, -50%) rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .mais-thinking-conic,
  .mais-thinking-dot {
    animation: none !important;
  }
}
</style>
