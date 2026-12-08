<script setup lang="ts">
import type { MaisNativeWebState } from '../api/maisNativeWeb.js'

defineProps<{ state: MaisNativeWebState }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto p-4 text-center" data-mais-native-chat>
    <div class="w-full max-w-sm space-y-3 rounded-xl border border-studio-border bg-studio-panel/60 p-5">
      <h2 class="font-semibold text-studio-ink">Mais Bot</h2>
      <p v-if="state.kind === 'pending'" role="status" class="text-sm text-studio-muted">正在连接主 Bot 会话…</p>
      <template v-else-if="state.kind === 'error'">
        <p role="alert" class="text-sm leading-relaxed text-studio-muted">暂时无法确认主 Bot 对话入口，请重试。</p>
        <button type="button" class="mobile-tap rounded-lg px-3 py-2 text-sm font-semibold text-studio-accent hover:text-studio-ink" @click="$emit('retry')">重试</button>
      </template>
      <p v-else-if="state.kind === 'unavailable'" class="text-sm leading-relaxed text-studio-muted">
        {{ state.reason === 'signin' ? '请使用个人账户登录 Mais，再打开主 Bot。'
          : state.reason === 'unassigned' ? '当前 Mais 账户尚未绑定主 Bot 会话。'
          : state.reason === 'account-changed' ? '其他标签页更改了 Mais 登录或连接，请刷新此页面后继续。'
            : '请从 Hub 的同源 Mais 页面打开主 Bot。' }}
      </p>
    </div>
  </div>
</template>
