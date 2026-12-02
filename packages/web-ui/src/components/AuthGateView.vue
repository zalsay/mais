<script setup lang="ts">
import { computed, ref } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import PersonalAgentAvatar, { type AvatarMood } from './PersonalAgentAvatar.vue'

const store = useHubStore()
const username = ref('')
const displayName = ref('')
const password = ref('')
const confirmPassword = ref('')
const loading = ref(false)
const errorMsg = ref('')

const isSetupMode = computed(() => !store.hasUsers)
const avatarMood = computed<AvatarMood>(() => {
  if (errorMsg.value) return 'error'
  if (loading.value) return 'running'
  return 'idle'
})

async function submit(): Promise<void> {
  errorMsg.value = ''
  if (!username.value.trim() || !password.value) {
    errorMsg.value = '请输入用户名和密码'
    return
  }
  if (isSetupMode.value && password.value !== confirmPassword.value) {
    errorMsg.value = '两次输入的密码不一致'
    return
  }

  loading.value = true
  try {
    if (isSetupMode.value) {
      await store.setupInitialAdmin({
        username: username.value.trim(),
        password: password.value,
        displayName: displayName.value.trim() || undefined,
      })
    } else {
      await store.loginWithPassword(username.value.trim(), password.value)
    }
  } catch (error) {
    errorMsg.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="auth-page dot-canvas flex min-h-dvh items-center justify-center p-4 md:p-6">
    <div class="agent-liquid-glass-static rounded-3xl w-full max-w-md p-5 md:p-8 flex flex-col gap-6">
      <div class="flex flex-col items-center text-center gap-3">
        <PersonalAgentAvatar :mood="avatarMood" :size="68" />
        <div>
          <h1 class="text-lg font-semibold text-studio-ink">
            {{ isSetupMode ? '初始化管理员账号' : '登录 Mais' }}
          </h1>
          <p class="text-xs text-studio-muted mt-1">
            {{ isSetupMode
              ? '首次使用，请设置管理员账号与密码'
              : '请登录以管理已接入的服务器与会话' }}
          </p>
        </div>
      </div>

      <form class="flex flex-col gap-3.5" @submit.prevent="submit">
        <label class="flex flex-col gap-1 text-xs text-studio-muted">
          <span>用户名</span>
          <input
            v-model="username"
            type="text"
            autocomplete="username"
            placeholder="例如 admin"
            class="rounded-xl border border-studio-border aurora-surface px-3.5 py-2.5 text-sm text-studio-ink placeholder:text-studio-muted/60 focus:border-studio-accent focus:outline-none"
          />
        </label>

        <label v-if="isSetupMode" class="flex flex-col gap-1 text-xs text-studio-muted">
          <span>显示名称（可选）</span>
          <input
            v-model="displayName"
            type="text"
            placeholder="例如 管理员"
            class="rounded-xl border border-studio-border aurora-surface px-3.5 py-2.5 text-sm text-studio-ink placeholder:text-studio-muted/60 focus:border-studio-accent focus:outline-none"
          />
        </label>

        <label class="flex flex-col gap-1 text-xs text-studio-muted">
          <span>密码</span>
          <input
            v-model="password"
            type="password"
            :autocomplete="isSetupMode ? 'new-password' : 'current-password'"
            placeholder="至少 4 位字符"
            class="rounded-xl border border-studio-border aurora-surface px-3.5 py-2.5 text-sm text-studio-ink placeholder:text-studio-muted/60 focus:border-studio-accent focus:outline-none"
          />
        </label>

        <label v-if="isSetupMode" class="flex flex-col gap-1 text-xs text-studio-muted">
          <span>确认密码</span>
          <input
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            placeholder="再次输入密码"
            class="rounded-xl border border-studio-border aurora-surface px-3.5 py-2.5 text-sm text-studio-ink placeholder:text-studio-muted/60 focus:border-studio-accent focus:outline-none"
          />
        </label>

        <p v-if="errorMsg" class="text-xs text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2">
          {{ errorMsg }}
        </p>

        <button
          type="submit"
          :disabled="loading"
          class="mt-1 w-full py-2.5 rounded-xl bg-studio-accent text-studio-on-accent text-sm font-semibold hover:opacity-90 disabled:opacity-50 transition-opacity"
        >
          {{ loading ? '处理中...' : isSetupMode ? '创建管理员并进入' : '登录' }}
        </button>
      </form>
    </div>
  </div>
</template>
