<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useHubStore } from '../stores/hubStore.js'

const store = useHubStore()
const baseUrl = ref('')
const token = ref('')
const saving = ref(false)
const savedNotice = ref('')
const errorNotice = ref('')

onMounted(() => {
  baseUrl.value = store.hubBaseUrl
  token.value = store.webToken
})

async function save(): Promise<void> {
  saving.value = true
  savedNotice.value = ''
  errorNotice.value = ''
  try {
    await store.connectHub({
      baseUrl: baseUrl.value.trim(),
      token: token.value.trim(),
    })
    if (store.connectionError) {
      errorNotice.value = store.connectionError
    } else {
      savedNotice.value = '连接已保存并建立'
    }
  } catch (err) {
    errorNotice.value = err instanceof Error ? err.message : String(err)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="max-w-xl mx-auto flex flex-col gap-5">
    <div class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex items-center justify-between gap-4">
      <div>
        <div class="text-xs text-studio-muted">当前连接状态</div>
        <div class="mt-1 flex items-center gap-2">
          <span
            class="w-2 h-2 rounded-full shrink-0"
            :class="store.hubConnected ? 'bg-studio-accent' : 'bg-rose-400'"
          />
          <span class="text-sm font-semibold text-studio-ink">
            {{ store.hubConnected ? '已连接到 Mais' : '未连接' }}
          </span>
        </div>
      </div>
      <span class="font-mono text-[11px] text-studio-muted truncate max-w-[240px]">
        {{ store.hubBaseUrl || '当前域名' }}
      </span>
    </div>

    <form class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex flex-col gap-4" @submit.prevent="save">
      <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
        <span>服务地址（留空默认使用当前域名）</span>
        <input
          v-model="baseUrl"
          placeholder="https://pie.meetlife.com.cn/dsh-hub"
          class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
        />
      </label>

      <label class="flex flex-col gap-1.5 text-xs text-studio-muted">
        <span>访问令牌（可选）</span>
        <input
          v-model="token"
          type="password"
          placeholder="留空则使用当前登录会话"
          class="rounded-lg border border-studio-border aurora-surface px-3 py-2 font-mono text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
        />
      </label>

      <p v-if="errorNotice || store.connectionError" class="text-xs text-amber-300">
        {{ errorNotice || store.connectionError }}
      </p>
      <p v-if="savedNotice" class="text-xs text-studio-accent">
        {{ savedNotice }}
      </p>

      <div class="flex justify-end pt-1">
        <button
          type="submit"
          :disabled="saving"
          class="px-4 py-2 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold hover:opacity-90 disabled:opacity-50"
        >
          {{ saving ? '连接中…' : '保存并连接' }}
        </button>
      </div>
    </form>
  </div>
</template>
