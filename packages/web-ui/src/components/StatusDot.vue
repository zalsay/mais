<script setup lang="ts">
import type { SessionStatusCategory } from '../types.js'

defineProps<{
  status: SessionStatusCategory
}>()
</script>

<template>
  <span v-if="status === 'running'" class="relative flex h-2 w-2 shrink-0">
    <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-studio-accent opacity-75" />
    <span class="relative inline-flex rounded-full h-2 w-2 bg-studio-accent" />
  </span>
  <span
    v-else-if="status === 'pending'"
    class="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
  />
  <span
    v-else-if="status === 'error'"
    class="w-1.5 h-1.5 rounded-full bg-rose-400 shrink-0"
  />
  <span
    v-else
    class="w-1.5 h-1.5 rounded-full bg-studio-muted/70 shrink-0"
  />
</template>
