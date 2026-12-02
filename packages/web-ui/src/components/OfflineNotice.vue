<script setup lang="ts">
defineProps<{ visible: boolean; redirectMessage?: string }>()
const emit = defineEmits<{ dismiss: [] }>()
</script>

<template>
  <div role="status" class="pointer-events-none fixed right-[max(1rem,env(safe-area-inset-right))] top-[max(1rem,env(safe-area-inset-top))] z-[60] sm:right-6 sm:top-6">
    <Transition name="offline-notice">
      <div
        v-if="visible || redirectMessage"
        class="pointer-events-auto flex items-center gap-2 rounded-xl border border-amber-300/30 bg-studio-panel px-4 py-3 text-sm text-studio-ink shadow-xl"
      >
        <span aria-hidden="true" class="material-symbols-outlined text-[19px] text-amber-300">{{ redirectMessage ? 'link_off' : 'cloud_off' }}</span>
        <span>{{ redirectMessage ?? '当前agent已离线' }}</span>
        <button
          v-if="!redirectMessage"
          type="button"
          class="ml-1 rounded p-1 text-studio-muted hover:text-studio-ink focus-visible:outline-amber-300"
          aria-label="关闭离线提醒"
          @click="emit('dismiss')"
        >
          <span aria-hidden="true" class="material-symbols-outlined text-[16px]">close</span>
        </button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .offline-notice-enter-active,
  .offline-notice-leave-active {
    transition: opacity 200ms ease, transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .offline-notice-enter-from,
  .offline-notice-leave-to {
    opacity: 0;
    transform: translate(1rem, -0.5rem);
  }
}
</style>
