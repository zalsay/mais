<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useHubStore } from '../stores/hubStore.js'
import {
  CODE_FONT_OPTIONS,
  UI_FONT_OPTIONS,
  resolveThemeVariant,
  useAppearanceSettings,
} from '../utils/appearance.js'
import AddNodePanel from './AddNodePanel.vue'
import ExternalApiKeyPanel from './ExternalApiKeyPanel.vue'
import HubSettingsPanel from './HubSettingsPanel.vue'
import MaisBotModelSettings from './MaisBotModelSettings.vue'
import MaisSpeechSettings from './MaisSpeechSettings.vue'
import ServerManagePanel from './ServerManagePanel.vue'
import StudioSelect, { type StudioSelectOption } from './StudioSelect.vue'
import {
  CENTER_SECTION_IDS,
  loadMobileCenterSection,
  matchesMobileLayout,
  saveMobileCenterSection,
} from '../utils/mobileLastPage.js'

const uiFontSelectOptions: ReadonlyArray<StudioSelectOption> = UI_FONT_OPTIONS.map(f => ({ value: f.value, label: f.label }))
const codeFontSelectOptions: ReadonlyArray<StudioSelectOption> = CODE_FONT_OPTIONS.map(f => ({ value: f.value, label: f.label }))
const userRoleOptions: ReadonlyArray<StudioSelectOption> = [
  { value: 'user', label: '普通用户' },
  { value: 'admin', label: '管理员' },
]

const props = withDefaults(defineProps<{
  mobileSubOpen?: boolean
}>(), {
  mobileSubOpen: false,
})

const emit = defineEmits<{
  close: []
  'update:mobileSubOpen': [open: boolean]
}>()

const store = useHubStore()
const { settings, resetTypography, resetEditingTheme, resetAllAppearance } = useAppearanceSettings()

type CenterSection = 'appearance' | 'mais-bot' | 'speech' | 'servers' | 'add-node' | 'connection' | 'external-api' | 'security' | 'users'
const initialMobileSection = matchesMobileLayout() ? loadMobileCenterSection() : null
const activeSection = ref<CenterSection>(
  initialMobileSection && (CENTER_SECTION_IDS as readonly string[]).includes(initialMobileSection)
    ? initialMobileSection as CenterSection
    : 'appearance',
)
const localMobileSubOpen = ref(false)
const mobileDetailOpen = computed({
  get: () => props.mobileSubOpen || localMobileSubOpen.value,
  set: (val: boolean) => {
    localMobileSubOpen.value = val
    emit('update:mobileSubOpen', val)
  },
})

function openMobileSection(id: CenterSection): void {
  activeSection.value = id
  mobileDetailOpen.value = true
}

const onlineNodesPercent = computed(() => {
  if (store.nodes.length === 0) return 0
  return Math.round((store.onlineNodesCount / store.nodes.length) * 100)
})

function sectionSummary(id: CenterSection): string {
  switch (id) {
    case 'appearance':
      return settings.value.displayMode === 'light' ? '浅色' : settings.value.displayMode === 'dark' ? '深色' : '跟随系统'
    case 'servers':
      return `${store.onlineNodesCount}/${store.nodes.length} 在线`
    case 'mais-bot':
      return store.maisBotModelConfig?.selectedModel || store.maisBotModelConfig?.currentModel || '默认'
    case 'users':
      return `${store.usersList.length} 人`
    default:
      return ''
  }
}

const navItems = computed(() => {
  const items: Array<{ id: CenterSection; label: string; icon: string }> = [
    { id: 'appearance', label: '外观', icon: 'palette' },
    { id: 'servers', label: '服务器管理', icon: 'storage' },
    { id: 'add-node', label: '接入服务器', icon: 'dns' },
    { id: 'connection', label: '连接设置', icon: 'tune' },
  ]
  if (store.currentUser) {
    items.splice(1, 0,
      { id: 'mais-bot', label: 'Mais Bot 模型', icon: 'smart_toy' },
      { id: 'speech', label: '语音模型 (ASR/TTS)', icon: 'record_voice_over' },
    )
  }
  if (store.currentUser) {
    items.push({ id: 'external-api', label: '外部 API Key', icon: 'key' })
  }
  if (store.currentUser || store.userAuthEnabled) {
    items.push({ id: 'security', label: '账号与安全', icon: 'shield_person' })
  }
  if (store.currentUser?.role === 'admin') {
    items.push({ id: 'users', label: `用户管理 (${store.usersList.length})`, icon: 'group' })
  }
  return items
})

const activeNav = computed(() => navItems.value.find(i => i.id === activeSection.value) ?? navItems.value[0]!)

const systemPrefersDark = ref(
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : true,
)

let mq: MediaQueryList | undefined
const onMqChange = (e: MediaQueryListEvent): void => {
  systemPrefersDark.value = e.matches
}

onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', onMqChange)
  }
  if (store.currentUser?.role === 'admin') {
    void store.fetchUsersList().catch(() => undefined)
  }
})

onUnmounted(() => {
  mq?.removeEventListener('change', onMqChange)
})

watch(activeSection, (section) => {
  if (section === 'users' && store.currentUser?.role === 'admin') {
    void store.fetchUsersList().catch(() => undefined)
  }
  if (matchesMobileLayout()) saveMobileCenterSection(section)
})

const activeResolvedTheme = computed(() =>
  resolveThemeVariant(settings.value.displayMode, systemPrefersDark.value),
)
const editingPalette = computed(() => settings.value.themes[settings.value.editingTheme])

function setColor(field: 'accentColor' | 'bgColor' | 'fgColor', value: string): void {
  const upper = value.trim().toUpperCase()
  if (/^#[0-9A-F]{6}$/.test(upper)) {
    settings.value.themes[settings.value.editingTheme][field] = upper
  }
}

// Account security state
const currentPassword = ref('')
const newPassword = ref('')
const pwdMsg = ref('')
const pwdErr = ref('')

// Admin user management state
const newUsername = ref('')
const newDisplayName = ref('')
const newUserPassword = ref('')
const newUserRole = ref<'user' | 'admin'>('user')
const userErr = ref('')

async function submitPasswordChange(): Promise<void> {
  pwdMsg.value = ''
  pwdErr.value = ''
  try {
    await store.changeOwnPassword(currentPassword.value, newPassword.value)
    currentPassword.value = ''
    newPassword.value = ''
    pwdMsg.value = '密码已更新'
  } catch (err) {
    pwdErr.value = err instanceof Error ? err.message : String(err)
  }
}

async function submitAddUser(): Promise<void> {
  userErr.value = ''
  try {
    await store.createHubUser({
      username: newUsername.value.trim(),
      displayName: newDisplayName.value.trim() || undefined,
      password: newUserPassword.value,
      role: newUserRole.value,
    })
    newUsername.value = ''
    newDisplayName.value = ''
    newUserPassword.value = ''
  } catch (err) {
    userErr.value = err instanceof Error ? err.message : String(err)
  }
}

async function removeUser(username: string): Promise<void> {
  userErr.value = ''
  try {
    await store.deleteHubUser(username)
  } catch (err) {
    userErr.value = err instanceof Error ? err.message : String(err)
  }
}

async function handleLogout(): Promise<void> {
  emit('close')
  await store.logoutUser()
}
</script>

<template>
  <div class="workspace-viewport flex flex-col dot-canvas text-studio-ink overflow-hidden md:flex-row">
    <!-- Left Settings Navigation Sidebar (Desktop) -->
    <aside class="hidden md:flex w-60 shrink-0 bg-studio-panel/80 backdrop-blur-xl border-r border-studio-border flex-col justify-between">
      <div>
        <div class="h-14 px-4 border-b border-studio-border bg-studio-header flex items-center justify-between gap-2 transition-colors">
          <button
            type="button"
            class="studio-header-btn mobile-tap border border-studio-border aurora-surface font-medium text-studio-ink hover:border-studio-accent/60 transition-colors"
            @click="emit('close')"
          >
            <span class="material-symbols-outlined">arrow_back</span>
            <span>返回工作台</span>
          </button>
          <span class="text-xs font-semibold text-studio-muted">个人中心</span>
        </div>

        <nav class="p-2.5 flex flex-col gap-1 overflow-x-auto">
          <button
            v-for="item in navItems"
            :key="item.id"
            type="button"
            class="flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium transition-colors shrink-0 text-left"
            :class="activeSection === item.id
              ? 'bg-studio-accent-soft text-studio-ink border border-studio-accent/40'
              : 'text-studio-muted hover:text-studio-ink hover:bg-studio-bg/50 border border-transparent'"
            @click="activeSection = item.id"
          >
            <span class="material-symbols-outlined" :class="activeSection === item.id ? 'text-studio-accent' : ''">{{ item.icon }}</span>
            <span>{{ item.label }}</span>
          </button>
        </nav>
      </div>

      <!-- Current User Footer -->
      <div v-if="store.currentUser" class="flex flex-col gap-2 p-3 border-t border-studio-border">
        <div class="flex items-center justify-between gap-2 px-1">
          <div class="min-w-0">
            <div class="text-xs font-medium text-studio-ink truncate">{{ store.currentUser.displayName }}</div>
            <div class="text-[11px] font-mono text-studio-muted truncate">@{{ store.currentUser.username }}</div>
          </div>
          <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-studio-accent-soft text-studio-accent shrink-0">
            {{ store.currentUser.role }}
          </span>
        </div>
        <button
          type="button"
          class="w-full py-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 text-xs text-rose-300 hover:bg-rose-500/20 transition-colors"
          @click="handleLogout"
        >
          退出登录
        </button>
      </div>
    </aside>

    <!-- Mobile Root Index: cc-sandbox MobileAccountSummary + Grouped Menu -->
    <div v-if="!mobileDetailOpen" class="flex flex-1 flex-col min-h-0 md:hidden">
      <header class="mobile-topbar">
        <div class="mobile-topbar__side" />
        <div class="mobile-topbar__center">
          <span class="mobile-topbar__title">我的</span>
        </div>
        <div class="mobile-topbar__side mobile-topbar__side--right" />
      </header>

      <div class="mobile-scroll-hidden flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pb-6 pt-2">
        <!-- MobileAccountSummary-style Card -->
        <section aria-label="账户概览" class="flex shrink-0 flex-col gap-3.5 rounded-2xl border border-studio-border bg-studio-panel/85 p-4">
          <div class="flex items-center gap-3">
            <div class="flex size-12 shrink-0 items-center justify-center rounded-full bg-studio-accent-soft border border-studio-accent/30 text-base font-semibold text-studio-accent">
              {{ (store.currentUser?.displayName || store.currentUser?.username || 'M').slice(0, 1).toUpperCase() }}
            </div>
            <div class="min-w-0 flex-1">
              <div class="truncate text-base font-semibold text-studio-ink">
                {{ store.currentUser?.displayName || '本地访问' }}
              </div>
              <div class="truncate font-mono text-xs text-studio-muted">
                {{ store.currentUser ? `@${store.currentUser.username}` : (store.hubConnected ? '已连接 Hub' : '未连接') }}
              </div>
            </div>
            <span
              class="shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium"
              :class="store.hubConnected ? 'bg-studio-accent-soft text-studio-accent' : 'bg-studio-bg text-studio-muted border border-studio-border'"
            >
              {{ store.currentUser?.role === 'admin' ? '管理员' : (store.hubConnected ? '在线' : '离线') }}
            </span>
          </div>

          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between text-xs text-studio-muted">
              <span>在线服务器节点 ({{ store.onlineNodesCount }}/{{ store.nodes.length }})</span>
              <strong class="font-mono text-studio-ink">{{ onlineNodesPercent }}%</strong>
            </div>
            <div class="h-1.5 w-full overflow-hidden rounded-full bg-studio-bg">
              <div class="h-full rounded-full bg-studio-accent transition-all" :style="{ width: `${onlineNodesPercent}%` }" />
            </div>
          </div>
        </section>

        <!-- Grouped Settings List -->
        <section aria-label="设置项" class="shrink-0 divide-y divide-studio-border/60 overflow-hidden rounded-2xl border border-studio-border bg-studio-panel/80">
          <button
            v-for="item in navItems"
            :key="item.id"
            type="button"
            class="flex w-full min-h-[52px] items-center justify-between gap-3 px-4 py-3 text-left active:bg-studio-bg/60"
            @click="openMobileSection(item.id)"
          >
            <span class="flex min-w-0 items-center gap-3">
              <span aria-hidden="true" class="material-symbols-outlined text-studio-accent">{{ item.icon }}</span>
              <span class="truncate text-sm font-medium text-studio-ink">{{ item.label }}</span>
            </span>
            <span class="flex shrink-0 items-center gap-1 text-xs text-studio-muted">
              <span v-if="sectionSummary(item.id)">{{ sectionSummary(item.id) }}</span>
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">chevron_right</span>
            </span>
          </button>
        </section>

        <button
          v-if="store.currentUser"
          type="button"
          class="min-h-[48px] w-full shrink-0 rounded-2xl border border-rose-500/35 bg-rose-500/10 text-sm font-medium text-rose-300 active:opacity-80"
          @click="handleLogout"
        >
          退出登录
        </button>
      </div>
    </div>

    <!-- Right Content Pane (Desktop always visible, Mobile when a section is pushed) -->
    <div class="flex-1 flex-col min-w-0 min-h-0" :class="mobileDetailOpen ? 'flex' : 'hidden md:flex'">
      <header class="mobile-topbar border-b border-studio-border/60 bg-studio-header md:hidden">
        <div class="mobile-topbar__side">
          <button
            type="button"
            aria-label="返回我的"
            class="mobile-header-disc"
            @click="mobileDetailOpen = false"
          >
            <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">chevron_left</span>
          </button>
        </div>
        <div class="mobile-topbar__center">
          <span class="mobile-topbar__title">{{ activeNav.label }}</span>
        </div>
        <div class="mobile-topbar__side mobile-topbar__side--right" />
      </header>

      <header class="hidden md:flex h-14 px-6 border-b border-studio-border bg-studio-header items-center justify-between shrink-0 transition-colors">
        <div class="flex items-center gap-2 text-sm font-semibold text-studio-ink">
          <span class="material-symbols-outlined text-studio-accent">{{ activeNav.icon }}</span>
          <span>{{ activeNav.label }}</span>
        </div>
      </header>

      <main class="mobile-scroll-hidden mobile-safe-bottom flex-1 overflow-y-auto px-4 py-5 md:px-10 md:py-8">
        <!-- Appearance Settings -->
        <div v-if="activeSection === 'appearance'" class="max-w-3xl mx-auto flex flex-col gap-8">
          <!-- Section 1: 主题模式 -->
          <section class="flex flex-col">
            <div class="pb-2.5 border-b border-studio-border flex items-center justify-between">
              <h2 class="text-xs font-medium text-studio-muted">主题模式</h2>
            </div>

            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <span class="text-sm text-studio-ink">显示模式</span>
              <div class="inline-flex items-center gap-1 rounded-lg bg-studio-panel p-1 border border-studio-border/70">
                <button
                  v-for="opt in ([
                    { id: 'light', label: '浅色' },
                    { id: 'dark', label: '深色' },
                    { id: 'system', label: '跟随系统' },
                  ] as const)"
                  :key="opt.id"
                  type="button"
                  class="px-3 py-1 rounded-md text-xs font-medium transition-colors"
                  :class="settings.displayMode === opt.id
                    ? 'bg-studio-bg text-studio-ink border border-studio-border shadow-sm'
                    : 'text-studio-muted hover:text-studio-ink'"
                  @click="settings.displayMode = opt.id"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>
          </section>

          <!-- Section 2: 排版 -->
          <section class="flex flex-col">
            <div class="pb-2.5 border-b border-studio-border flex items-center justify-between">
              <h2 class="text-xs font-medium text-studio-muted">排版</h2>
              <button
                type="button"
                class="text-xs text-studio-muted hover:text-studio-ink transition-colors"
                @click="resetTypography"
              >
                恢复默认
              </button>
            </div>

            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <div class="flex items-center gap-1.5">
                <span class="text-sm text-studio-ink">界面字号</span>
                <span
                  class="material-symbols-outlined ui-icon-sm text-studio-muted cursor-help"
                  title="调整工作台界面的基础字体大小（12px–20px）"
                >
                  help
                </span>
              </div>
              <div class="flex items-center gap-3 w-full sm:w-auto sm:min-w-[240px]">
                <input
                  v-model.number="settings.uiFontSize"
                  type="range"
                  min="12"
                  max="20"
                  step="1"
                  class="flex-1 accent-[var(--color-studio-accent)] cursor-pointer"
                />
                <span class="w-11 text-right font-mono text-xs text-studio-ink">{{ settings.uiFontSize }}px</span>
              </div>
            </div>

            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <div class="flex items-center gap-1.5">
                <span class="text-sm text-studio-ink">代码字号</span>
                <span
                  class="material-symbols-outlined ui-icon-sm text-studio-muted cursor-help"
                  title="调整代码块与等宽文本的字体大小（11px–18px）"
                >
                  help
                </span>
              </div>
              <div class="flex items-center gap-3 w-full sm:w-auto sm:min-w-[240px]">
                <input
                  v-model.number="settings.codeFontSize"
                  type="range"
                  min="11"
                  max="18"
                  step="1"
                  class="flex-1 accent-[var(--color-studio-accent)] cursor-pointer"
                />
                <span class="w-11 text-right font-mono text-xs text-studio-ink">{{ settings.codeFontSize }}px</span>
              </div>
            </div>
          </section>

          <!-- Section 3: 主题自定义 -->
          <section class="flex flex-col">
            <div class="pb-2.5 border-b border-studio-border flex items-center justify-between">
              <div class="flex items-center gap-2">
                <h2 class="text-xs font-medium text-studio-muted">主题自定义</h2>
                <span
                  v-if="settings.editingTheme !== activeResolvedTheme"
                  class="text-[11px] text-studio-accent"
                >
                  （当前显示为{{ activeResolvedTheme === 'dark' ? '深色' : '浅色' }}，正在编辑{{ settings.editingTheme === 'dark' ? '深色' : '浅色' }}配色）
                </span>
              </div>
              <button
                type="button"
                class="text-xs text-studio-muted hover:text-studio-ink transition-colors"
                @click="resetEditingTheme"
              >
                恢复默认
              </button>
            </div>

            <!-- 编辑主题 -->
            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <span class="text-sm text-studio-ink">编辑主题</span>
              <div class="inline-flex items-center gap-1 rounded-lg bg-studio-panel p-1 border border-studio-border/70">
                <button
                  v-for="variant in ([
                    { id: 'light', label: '浅色' },
                    { id: 'dark', label: '深色' },
                  ] as const)"
                  :key="variant.id"
                  type="button"
                  class="px-3 py-1 rounded-md text-xs font-medium transition-colors"
                  :class="settings.editingTheme === variant.id
                    ? 'bg-studio-bg text-studio-ink border border-studio-border shadow-sm'
                    : 'text-studio-muted hover:text-studio-ink'"
                  @click="settings.editingTheme = variant.id"
                >
                  {{ variant.label }}
                </button>
              </div>
            </div>

            <!-- 强调色 -->
            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <div class="flex items-center gap-1.5">
                <span class="text-sm text-studio-ink">强调色</span>
                <span
                  class="material-symbols-outlined ui-icon-sm text-studio-muted cursor-help"
                  title="用于主按钮、高亮边框与交互焦点"
                >
                  help
                </span>
              </div>
              <label class="inline-flex items-center gap-2.5 cursor-pointer">
                <span
                  class="w-5 h-5 rounded-md border border-studio-border shadow-sm relative overflow-hidden shrink-0"
                  :style="{ backgroundColor: editingPalette.accentColor }"
                >
                  <input
                    type="color"
                    :value="editingPalette.accentColor"
                    class="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                    @input="setColor('accentColor', ($event.target as HTMLInputElement).value)"
                  />
                </span>
                <span class="font-mono text-xs text-studio-ink">{{ editingPalette.accentColor }}</span>
              </label>
            </div>

            <!-- 背景 -->
            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <div class="flex items-center gap-1.5">
                <span class="text-sm text-studio-ink">背景</span>
                <span
                  class="material-symbols-outlined ui-icon-sm text-studio-muted cursor-help"
                  title="画布及页面主背景色"
                >
                  help
                </span>
              </div>
              <label class="inline-flex items-center gap-2.5 cursor-pointer">
                <span
                  class="w-5 h-5 rounded-md border border-studio-border shadow-sm relative overflow-hidden shrink-0"
                  :style="{ backgroundColor: editingPalette.bgColor }"
                >
                  <input
                    type="color"
                    :value="editingPalette.bgColor"
                    class="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                    @input="setColor('bgColor', ($event.target as HTMLInputElement).value)"
                  />
                </span>
                <span class="font-mono text-xs text-studio-ink">{{ editingPalette.bgColor }}</span>
              </label>
            </div>

            <!-- 前景 -->
            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <div class="flex items-center gap-1.5">
                <span class="text-sm text-studio-ink">前景</span>
                <span
                  class="material-symbols-outlined ui-icon-sm text-studio-muted cursor-help"
                  title="正文文本与主要前景元素颜色"
                >
                  help
                </span>
              </div>
              <label class="inline-flex items-center gap-2.5 cursor-pointer">
                <span
                  class="w-5 h-5 rounded-md border border-studio-border shadow-sm relative overflow-hidden shrink-0"
                  :style="{ backgroundColor: editingPalette.fgColor }"
                >
                  <input
                    type="color"
                    :value="editingPalette.fgColor"
                    class="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                    @input="setColor('fgColor', ($event.target as HTMLInputElement).value)"
                  />
                </span>
                <span class="font-mono text-xs text-studio-ink">{{ editingPalette.fgColor }}</span>
              </label>
            </div>

            <!-- 界面字体 -->
            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <span class="text-sm text-studio-ink">界面字体</span>
              <div class="w-44">
                <StudioSelect
                  v-model="settings.themes[settings.editingTheme].uiFont"
                  :options="uiFontSelectOptions"
                  variant="compact"
                  align="right"
                  aria-label="界面字体"
                />
              </div>
            </div>

            <!-- 代码字体 -->
            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <span class="text-sm text-studio-ink">代码字体</span>
              <div class="w-44">
                <StudioSelect
                  v-model="settings.themes[settings.editingTheme].codeFont"
                  :options="codeFontSelectOptions"
                  variant="compact"
                  align="right"
                  aria-label="代码字体"
                />
              </div>
            </div>

            <!-- 对比度 -->
            <div class="py-4 flex flex-wrap items-center justify-between gap-4 border-b border-studio-border/50">
              <div class="flex items-center gap-1.5">
                <span class="text-sm text-studio-ink">对比度</span>
                <span
                  class="material-symbols-outlined ui-icon-sm text-studio-muted cursor-help"
                  title="调节边框、次要文字与面板表面的对比强度（75%–130%）"
                >
                  help
                </span>
              </div>
              <div class="flex items-center gap-3 w-full sm:w-auto sm:min-w-[240px]">
                <input
                  v-model.number="settings.themes[settings.editingTheme].contrast"
                  type="range"
                  min="75"
                  max="130"
                  step="5"
                  class="flex-1 accent-[var(--color-studio-accent)] cursor-pointer"
                />
                <span class="w-11 text-right font-mono text-xs text-studio-ink">{{ editingPalette.contrast }}%</span>
              </div>
            </div>
          </section>

          <div class="pt-4 border-t border-studio-border/50 flex items-center justify-end">
            <button
              type="button"
              class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-studio-border bg-studio-bg text-xs font-medium text-studio-ink hover:border-studio-accent hover:text-studio-accent transition-colors"
              @click="resetAllAppearance"
            >
              <span class="material-symbols-outlined">restart_alt</span>
              <span>恢复默认</span>
            </button>
          </div>
        </div>

        <MaisBotModelSettings v-else-if="activeSection === 'mais-bot'" />
        <MaisSpeechSettings v-else-if="activeSection === 'speech'" />

        <!-- Server Management Section -->
        <ServerManagePanel
          v-else-if="activeSection === 'servers'"
          @open-add-node="activeSection = 'add-node'"
        />

        <!-- Add Node Section -->
        <AddNodePanel
          v-else-if="activeSection === 'add-node'"
          @connected="activeSection = 'servers'"
        />

        <!-- Hub Connection Settings Section -->
        <HubSettingsPanel v-else-if="activeSection === 'connection'" />

        <!-- External Group-Chat API Keys Section -->
        <ExternalApiKeyPanel v-else-if="activeSection === 'external-api'" />

        <!-- Account Security Section -->
        <div v-else-if="activeSection === 'security'" class="max-w-xl mx-auto flex flex-col gap-6">
          <div class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex items-center justify-between gap-4">
            <div>
              <div class="text-xs text-studio-muted">当前登录账号</div>
              <div class="mt-1 flex items-center gap-2">
                <span class="text-base font-semibold text-studio-ink">{{ store.currentUser?.displayName }}</span>
                <span class="font-mono text-xs text-studio-muted">@{{ store.currentUser?.username }}</span>
                <span class="font-mono text-[11px] px-1.5 py-0.5 rounded bg-studio-accent-soft text-studio-accent">
                  {{ store.currentUser?.role }}
                </span>
              </div>
            </div>
            <button
              type="button"
              class="px-3.5 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 text-xs text-rose-200 hover:bg-rose-500/25"
              @click="handleLogout"
            >
              退出登录
            </button>
          </div>

          <form class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex flex-col gap-3.5" @submit.prevent="submitPasswordChange">
            <h3 class="text-sm font-semibold text-studio-ink">修改当前密码</h3>
            <input
              v-model="currentPassword"
              type="password"
              placeholder="当前密码"
              class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
            />
            <input
              v-model="newPassword"
              type="password"
              placeholder="新密码（至少 4 位）"
              class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none"
            />
            <p v-if="pwdErr" class="text-xs text-rose-300">{{ pwdErr }}</p>
            <p v-if="pwdMsg" class="text-xs text-studio-accent">{{ pwdMsg }}</p>
            <div class="flex justify-end pt-1">
              <button type="submit" class="px-4 py-2 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold">
                保存新密码
              </button>
            </div>
          </form>
        </div>

        <!-- Admin User Management Section -->
        <div v-else class="max-w-2xl mx-auto flex flex-col gap-5">
          <div class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex flex-col gap-2.5">
            <h3 class="text-sm font-semibold text-studio-ink">已创建账号 ({{ store.usersList.length }})</h3>
            <div class="flex flex-col gap-2">
              <div
                v-for="u in store.usersList"
                :key="u.username"
                class="flex items-center justify-between px-3.5 py-2.5 rounded-xl border border-studio-border bg-studio-bg/70 text-xs"
              >
                <div>
                  <span class="font-medium text-studio-ink">{{ u.displayName }}</span>
                  <span class="font-mono text-studio-muted ml-1.5">@{{ u.username }}</span>
                  <span class="ml-2 px-1.5 py-0.5 rounded bg-studio-panel text-[10px] font-mono text-studio-accent">{{ u.role }}</span>
                </div>
                <button
                  v-if="u.username !== store.currentUser?.username"
                  type="button"
                  class="text-rose-300 hover:underline text-[11px]"
                  @click="removeUser(u.username)"
                >
                  删除
                </button>
              </div>
            </div>
          </div>

          <form class="rounded-2xl border border-studio-border bg-studio-panel p-5 flex flex-col gap-3" @submit.prevent="submitAddUser">
            <h3 class="text-sm font-semibold text-studio-ink">添加新用户</h3>
            <div class="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <input v-model="newUsername" placeholder="用户名" class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
              <input v-model="newDisplayName" placeholder="显示名（可选）" class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
            </div>
            <div class="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <input v-model="newUserPassword" type="password" placeholder="初始密码" class="rounded-lg border border-studio-border aurora-surface px-3 py-2 text-xs text-studio-ink focus:border-studio-accent focus:outline-none" />
              <StudioSelect v-model="newUserRole" :options="userRoleOptions" aria-label="用户角色" />
            </div>
            <p v-if="userErr" class="text-xs text-rose-300">{{ userErr }}</p>
            <div class="flex justify-end pt-1">
              <button type="submit" class="px-4 py-2 rounded-lg bg-studio-accent text-studio-on-accent text-xs font-semibold">
                添加用户
              </button>
            </div>
          </form>
        </div>
      </main>
    </div>
  </div>
</template>
