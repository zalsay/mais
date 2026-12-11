<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { ReasoningEffort } from '@dsh-hub/protocol'
import { resolveSessionModelEfforts } from '../utils/reasoningEffort.js'
import type { SessionModelsSnapshot } from '../types.js'
import ReasoningEffortSlider from './ReasoningEffortSlider.vue'
import StudioSelect, { type StudioSelectOption } from './StudioSelect.vue'

export interface ComposerMenuItem {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly insertText: string
  readonly kind: 'command' | 'prompt'
}

export interface PendingAttachmentPayload {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly dataBase64: string
}

interface InternalAttachment extends PendingAttachmentPayload {
  readonly id: string
  readonly previewUrl?: string
}

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_SINGLE_BYTES = 15 * 1024 * 1024
const MAX_TOTAL_BYTES = 20 * 1024 * 1024

const props = withDefaults(defineProps<{
  modelValue: string
  running: boolean
  sendMode: 'queue' | 'steer'
  models?: SessionModelsSnapshot
  presets?: ReadonlyArray<{ readonly id: string; readonly name?: string; readonly broken?: string }>
  agentPreset?: string
  hasQueue?: boolean
  menuItems?: ReadonlyArray<ComposerMenuItem>
  accentColor?: string | null
}>(), {
  hasQueue: false,
  menuItems: () => [],
  accentColor: undefined,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'update:sendMode': [mode: 'queue' | 'steer']
  submit: [mode: 'queue' | 'steer', attachments: PendingAttachmentPayload[]]
  cancel: []
  selectModel: [provider: string, model: string, reasoningEffort?: ReasoningEffort | string]
  selectPreset: [presetId: string]
}>()

const cardRef = ref<HTMLElement | null>(null)
const textareaEl = ref<HTMLTextAreaElement | null>(null)
const imageInputEl = ref<HTMLInputElement | null>(null)
const fileInputEl = ref<HTMLInputElement | null>(null)

const menuOpen = ref(false)
const menuPinnedByClick = ref(false)
const highlightedIndex = ref(0)
const dragActive = ref(false)
const attachments = ref<InternalAttachment[]>([])
const attachmentError = ref('')
const previewImage = ref<InternalAttachment | null>(null)
let dragDepth = 0

const isEmpty = computed(() => props.modelValue.trim() === '' && attachments.value.length === 0)
const primaryStops = computed(() => props.running && isEmpty.value)
const primaryDisabled = computed(() => !primaryStops.value && isEmpty.value)

const placeholderText = computed(() => {
  if (props.running) {
    if (props.hasQueue && isEmpty.value) {
      return 'Cmd/Ctrl+Enter 插话发送全部排队消息，或输入新消息…'
    }
    return props.sendMode === 'steer'
      ? '输入中途插话消息（Cmd/Ctrl+Enter 改为排队）…'
      : '输入排队消息，/ 调用指令（Cmd/Ctrl+Enter 改为插话）…'
  }
  return '发消息或创建任务，/ 调用指令，拖入或粘贴文件与图片'
})

const slashFilter = computed(() => {
  const m = props.modelValue.match(/^\/([^\s\n]*)$/)
  return m ? m[1]!.toLowerCase() : null
})

const visibleMenuItems = computed(() => {
  if (slashFilter.value !== null) {
    const q = slashFilter.value
    return props.menuItems.filter(
      item => item.kind === 'command' && (item.title.toLowerCase().includes(q) || (item.description ?? '').toLowerCase().includes(q)),
    )
  }
  return props.menuItems
})

watch(() => props.modelValue, async () => {
  if (slashFilter.value !== null) {
    menuOpen.value = visibleMenuItems.value.length > 0
    menuPinnedByClick.value = false
    highlightedIndex.value = 0
  } else if (!menuPinnedByClick.value) {
    menuOpen.value = false
  }
  await nextTick()
  resizeTextarea()
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

async function addPickedFiles(fileList: readonly File[]): Promise<void> {
  if (fileList.length === 0) return
  attachmentError.value = ''
  let totalBytes = attachments.value.reduce((sum, item) => sum + item.size, 0)

  for (const file of fileList) {
    if (file.size > MAX_SINGLE_BYTES) {
      attachmentError.value = `文件 "${file.name}" 超过单文件 15 MB 限制`
      continue
    }
    if (totalBytes + file.size > MAX_TOTAL_BYTES) {
      attachmentError.value = '单条消息附件总大小不能超过 20 MB'
      break
    }
    try {
      const dataBase64 = await readFileAsBase64(file)
      const isImage = IMAGE_MIME_TYPES.has(file.type)
      const previewUrl = isImage ? URL.createObjectURL(file) : undefined
      attachments.value.push({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        kind: isImage ? 'image' : 'file',
        name: file.name || (isImage ? 'image.png' : 'file'),
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        dataBase64,
        previewUrl,
      })
      totalBytes += file.size
    } catch {
      attachmentError.value = `读取文件 "${file.name}" 失败`
    }
  }
}

function removeAttachment(id: string): void {
  const target = attachments.value.find(a => a.id === id)
  if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
  if (previewImage.value?.id === id) previewImage.value = null
  attachments.value = attachments.value.filter(a => a.id !== id)
}

function clearAttachments(): PendingAttachmentPayload[] {
  const payload: PendingAttachmentPayload[] = attachments.value.map(a => ({
    kind: a.kind,
    name: a.name,
    mimeType: a.mimeType,
    size: a.size,
    dataBase64: a.dataBase64,
  }))
  for (const a of attachments.value) {
    if (a.previewUrl) URL.revokeObjectURL(a.previewUrl)
  }
  attachments.value = []
  previewImage.value = null
  attachmentError.value = ''
  return payload
}

function triggerPickImages(): void {
  menuOpen.value = false
  menuPinnedByClick.value = false
  imageInputEl.value?.click()
}

function triggerPickFiles(): void {
  menuOpen.value = false
  menuPinnedByClick.value = false
  fileInputEl.value?.click()
}

function onPickedInput(e: Event): void {
  const input = e.target as HTMLInputElement
  const picked = input.files ? [...input.files] : []
  input.value = ''
  void addPickedFiles(picked)
  focusInput()
}

function onPaste(e: ClipboardEvent): void {
  const items = e.clipboardData?.files
  if (!items || items.length === 0) return
  e.preventDefault()
  void addPickedFiles([...items])
}

function onDragEnter(e: DragEvent): void {
  if (!e.dataTransfer?.types.includes('Files')) return
  dragDepth += 1
  dragActive.value = true
}

function onDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragActive.value = false
}

function onDrop(e: DragEvent): void {
  dragDepth = 0
  dragActive.value = false
  const files = e.dataTransfer?.files ? [...e.dataTransfer.files] : []
  if (files.length > 0) {
    void addPickedFiles(files)
    focusInput()
  }
}

function resizeTextarea(): void {
  const el = textareaEl.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.max(36, el.scrollHeight)}px`
}

function focusInput(): void {
  textareaEl.value?.focus()
}

function onCardMouseDown(e: MouseEvent): void {
  if (e.button !== 0 || e.defaultPrevented) return
  const target = e.target
  if (!(target instanceof Element) || !cardRef.value?.contains(target)) return
  if (target.closest('[data-composer-overlay]')) return
  const control = target.closest('button, a, input, select, textarea, [role="button"], [tabindex]')
  if (control && control !== cardRef.value && cardRef.value.contains(control)) return
  e.preventDefault()
  focusInput()
}

function toggleMenu(): void {
  if (menuOpen.value) {
    menuOpen.value = false
    menuPinnedByClick.value = false
  } else {
    menuOpen.value = true
    menuPinnedByClick.value = true
    highlightedIndex.value = 0
    focusInput()
  }
}

function selectMenuItem(item: ComposerMenuItem): void {
  menuOpen.value = false
  menuPinnedByClick.value = false
  emit('update:modelValue', item.insertText)
  void nextTick(() => {
    resizeTextarea()
    focusInput()
  })
}

function onTextareaInput(e: Event): void {
  const val = (e.target as HTMLTextAreaElement).value
  emit('update:modelValue', val)
}

function submitWithMode(targetMode: 'queue' | 'steer'): void {
  if (isEmpty.value) return
  menuOpen.value = false
  menuPinnedByClick.value = false
  const attached = clearAttachments()
  emit('submit', targetMode, attached)
}

function onTextareaKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return

  if (menuOpen.value && slashFilter.value !== null && visibleMenuItems.value.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      highlightedIndex.value = (highlightedIndex.value + 1) % visibleMenuItems.value.length
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      highlightedIndex.value = (highlightedIndex.value - 1 + visibleMenuItems.value.length) % visibleMenuItems.value.length
      return
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
      const picked = visibleMenuItems.value[highlightedIndex.value]
      if (picked && props.modelValue.trim() !== picked.insertText.trim()) {
        e.preventDefault()
        selectMenuItem(picked)
        return
      }
      if (picked && e.key === 'Tab') {
        e.preventDefault()
        selectMenuItem(picked)
        return
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      menuOpen.value = false
      menuPinnedByClick.value = false
      return
    }
  } else if (menuOpen.value && e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    menuOpen.value = false
    menuPinnedByClick.value = false
    return
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    const complementary = e.metaKey || e.ctrlKey
    if (isEmpty.value) return
    const targetMode: 'queue' | 'steer' = props.running
      ? (complementary ? (props.sendMode === 'queue' ? 'steer' : 'queue') : props.sendMode)
      : 'queue'
    submitWithMode(targetMode)
  }
}

function onPrimaryClick(): void {
  if (primaryStops.value) {
    emit('cancel')
    return
  }
  submitWithMode(props.running ? props.sendMode : 'queue')
}

const presetOptions = computed<StudioSelectOption[]>(() =>
  (props.presets ?? []).map(p => ({
    value: p.id,
    label: p.name || p.id,
  })),
)

const modelOptions = computed<StudioSelectOption[]>(() =>
  (props.models?.groups ?? []).flatMap(group =>
    group.models.map(m => ({
      value: `${group.id}::${m.id}`,
      label: m.name,
      description: m.description,
      group: group.name,
    })),
  ),
)

const effortControls = computed(() => resolveSessionModelEfforts(props.models))

const currentReasoningEffort = computed<string>(() => effortControls.value.value)

function onModelSelect(value: string): void {
  const sep = value.indexOf('::')
  if (sep <= 0) return
  emit('selectModel', value.slice(0, sep), value.slice(sep + 2))
}

function onEffortChange(effort: string): void {
  const cur = props.models?.current
  if (cur?.provider && cur?.model) {
    emit('selectModel', cur.provider, cur.model, effort)
    return
  }
  const first = modelOptions.value[0]?.value
  if (!first) return
  const sep = first.indexOf('::')
  if (sep <= 0) return
  emit('selectModel', first.slice(0, sep), first.slice(sep + 2), effort)
}

function onPresetSelect(value: string): void {
  if (value) emit('selectPreset', value)
}

function onDocumentPointerDown(e: PointerEvent): void {
  if (!menuOpen.value) return
  const target = e.target
  if (target instanceof Node && cardRef.value?.contains(target)) return
  menuOpen.value = false
  menuPinnedByClick.value = false
}

onMounted(() => {
  resizeTextarea()
  document.addEventListener('pointerdown', onDocumentPointerDown)
})

onUnmounted(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  for (const a of attachments.value) {
    if (a.previewUrl) URL.revokeObjectURL(a.previewUrl)
  }
})

defineExpose({ focus: focusInput })
</script>

<template>
  <div class="dsh-composer-root">
    <!-- Hidden Native Pickers -->
    <input
      ref="imageInputEl"
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif"
      multiple
      hidden
      @change="onPickedInput"
    />
    <input
      ref="fileInputEl"
      type="file"
      multiple
      hidden
      @change="onPickedInput"
    />

    <!-- Validation Error Notice -->
    <div
      v-if="attachmentError"
      class="w-full mb-1.5 px-3 py-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 text-xs text-rose-200 flex items-center justify-between gap-2"
    >
      <span>{{ attachmentError }}</span>
      <button type="button" class="text-rose-200/80 hover:text-rose-100" @click="attachmentError = ''">关闭</button>
    </div>

    <div
      ref="cardRef"
      tabindex="-1"
      class="dsh-composer-card transition-colors"
      :class="dragActive ? 'is-drag-active' : undefined"
      @mousedown="onCardMouseDown"
      @dragenter.prevent="onDragEnter"
      @dragover.prevent
      @dragleave="onDragLeave"
      @drop.prevent="onDrop"
    >
      <!-- Floating Menu (Upload + Commands / Quick Prompts) -->
      <div v-if="menuOpen" class="dsh-composer-overlay-anchor" data-composer-overlay>
        <div
          role="listbox"
          aria-label="上传附件与调用指令"
          class="dsh-composer-menu studio-dropdown-panel p-1.5 flex flex-col gap-0.5 max-h-72 overflow-y-auto"
        >
          <template v-if="slashFilter === null">
            <button
              type="button"
              class="w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-3 text-studio-ink hover:bg-studio-accent-soft transition-colors"
              @mousedown.prevent="triggerPickImages"
            >
              <div class="flex items-center gap-2 min-w-0">
                <span class="material-symbols-outlined text-studio-accent">add_photo_alternate</span>
                <span class="text-xs font-medium">上传图片</span>
                <span class="text-[11px] text-studio-muted truncate">PNG / JPG / WebP / GIF</span>
              </div>
              <span class="text-[10px] font-mono text-studio-muted shrink-0">图片</span>
            </button>

            <button
              type="button"
              class="w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-3 text-studio-ink hover:bg-studio-accent-soft transition-colors"
              @mousedown.prevent="triggerPickFiles"
            >
              <div class="flex items-center gap-2 min-w-0">
                <span class="material-symbols-outlined text-studio-accent">upload_file</span>
                <span class="text-xs font-medium">上传文件</span>
                <span class="text-[11px] text-studio-muted truncate">代码、文档或任意附件</span>
              </div>
              <span class="text-[10px] font-mono text-studio-muted shrink-0">文件</span>
            </button>

            <div v-if="visibleMenuItems.length > 0" class="my-1 border-t border-studio-border/60" />
          </template>

          <button
            v-for="(item, idx) in visibleMenuItems"
            :key="item.id"
            type="button"
            role="option"
            :aria-selected="idx === highlightedIndex"
            class="w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-3 transition-colors"
            :class="slashFilter !== null && idx === highlightedIndex ? 'bg-studio-accent-soft text-studio-ink' : 'text-studio-ink hover:bg-studio-bg/60'"
            @mouseenter="highlightedIndex = idx"
            @mousedown.prevent="selectMenuItem(item)"
          >
            <div class="min-w-0 flex items-center gap-2">
              <span
                class="text-xs font-medium shrink-0"
                :class="item.kind === 'command' ? 'font-mono text-studio-accent' : 'text-studio-ink'"
              >
                {{ item.title }}
              </span>
              <span v-if="item.description" class="text-[11px] text-studio-muted truncate">
                {{ item.description }}
              </span>
            </div>
            <span class="text-[10px] font-mono text-studio-muted shrink-0">
              {{ item.kind === 'command' ? '指令' : '提示' }}
            </span>
          </button>
        </div>
      </div>

      <!-- Drag Drop Hint -->
      <div
        v-if="dragActive"
        class="mx-3 mt-1 px-3 py-2 rounded-xl border border-dashed border-studio-accent bg-studio-accent-soft text-xs text-studio-ink text-center"
      >
        松开鼠标即可添加图片或文件（单文件最大 15 MB）
      </div>

      <!-- Attachment Rail (Images + Files, dsh ComposerAttachments style) -->
      <div v-if="attachments.length > 0" class="dsh-attachment-rail">
        <div
          v-for="att in attachments"
          :key="att.id"
          class="relative group shrink-0"
        >
          <!-- Image Thumbnail -->
          <div v-if="att.kind === 'image' && att.previewUrl" class="relative w-14 h-14">
            <button
              type="button"
              class="w-14 h-14 rounded-lg overflow-hidden border border-studio-border bg-studio-bg block hover:border-studio-accent/60 transition-colors"
              :title="`预览 ${att.name}`"
              @click="previewImage = att"
            >
              <img :src="att.previewUrl" :alt="att.name" class="w-full h-full object-cover" />
            </button>
            <button
              type="button"
              class="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-studio-panel border border-studio-border text-studio-ink flex items-center justify-center text-[10px] hover:border-rose-400 hover:text-rose-300"
              :aria-label="`移除图片 ${att.name}`"
              @click="removeAttachment(att.id)"
            >
              ×
            </button>
          </div>

          <!-- Generic File Card -->
          <div
            v-else
            class="h-14 max-w-48 rounded-lg border border-studio-border bg-studio-panel/85 px-2.5 pr-6 flex items-center gap-2 relative"
          >
            <span class="material-symbols-outlined text-studio-accent shrink-0">description</span>
            <div class="min-w-0">
              <div class="text-xs font-medium text-studio-ink truncate">{{ att.name }}</div>
              <div class="text-[10px] font-mono text-studio-muted">{{ formatBytes(att.size) }}</div>
            </div>
            <button
              type="button"
              class="absolute top-1 right-1 w-4 h-4 rounded-full text-studio-muted hover:text-rose-300 flex items-center justify-center text-[11px]"
              :aria-label="`移除文件 ${att.name}`"
              @click="removeAttachment(att.id)"
            >
              ×
            </button>
          </div>
        </div>
      </div>

      <!-- Scrollable Auto-Grow Textarea -->
      <div class="dsh-composer-scroll">
        <textarea
          ref="textareaEl"
          :value="modelValue"
          rows="1"
          enterkeyhint="send"
          aria-label="发送消息"
          :placeholder="placeholderText"
          class="dsh-composer-input text-base md:text-sm text-studio-ink placeholder:text-studio-muted"
          @input="onTextareaInput"
          @keydown="onTextareaKeydown"
          @paste="onPaste"
        />
      </div>

      <!-- Bottom Control Row (dsh InputBar chrome) -->
      <div class="dsh-composer-row">
        <div class="dsh-composer-tools">
          <button
            type="button"
            class="dsh-composer-add transition-colors"
            title="上传图片/文件或调用指令"
            aria-label="上传图片/文件或调用指令"
            aria-haspopup="listbox"
            :aria-expanded="menuOpen"
            @mousedown.prevent
            @click="toggleMenu"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              <path d="M8 3.25v9.5M3.25 8h9.5" />
            </svg>
          </button>

          <div v-if="(presets && presets.length > 0) || running" class="dsh-composer-modes">
            <StudioSelect
              v-if="presets && presets.length > 0"
              :model-value="agentPreset || 'standard'"
              :options="presetOptions"
              variant="ghost"
              placement="top"
              align="left"
              menu-min-width-class="min-w-[11rem]"
              title="切换预设角色"
              aria-label="切换预设角色"
              @update:model-value="onPresetSelect"
            />

            <button
              v-if="running"
              type="button"
              class="dsh-composer-chip transition-colors"
              :class="sendMode === 'steer'
                ? 'bg-studio-accent-soft text-studio-accent'
                : 'text-studio-muted hover:text-studio-ink'"
              title="切换排队发送或中途插话"
              @mousedown.prevent
              @click="emit('update:sendMode', sendMode === 'queue' ? 'steer' : 'queue')"
            >
              {{ sendMode === 'steer' ? '中途插话' : '排队发送' }}
            </button>
          </div>
        </div>

        <div class="dsh-composer-trailing">
          <StudioSelect
            v-if="models"
            :model-value="`${models.current.provider}::${models.current.model}`"
            :options="modelOptions"
            variant="ghost"
            placement="top"
            align="right"
            menu-min-width-class="min-w-[17rem]"
            :slider-available="effortControls.sliderAvailable"
            :accent-color="accentColor"
            title="切换模型"
            aria-label="切换模型"
            @update:model-value="onModelSelect"
          >
            <template #slider="{ openModels, selectedLabel }">
              <ReasoningEffortSlider
                :model-value="currentReasoningEffort"
                :efforts="effortControls.efforts"
                :model-label="selectedLabel"
                interactive-model
                :disabled="modelOptions.length === 0"
                :accent-color="accentColor"
                @open-models="openModels"
                @update:model-value="onEffortChange"
              />
            </template>
          </StudioSelect>

          <button
            v-if="running && !isEmpty"
            type="button"
            class="dsh-composer-primary bg-studio-panel text-studio-ink border border-studio-border hover:border-rose-400/60 hover:text-rose-300"
            title="停止生成"
            aria-label="停止生成"
            @mousedown.prevent
            @click="emit('cancel')"
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
            </svg>
          </button>

          <button
            type="button"
            class="dsh-composer-primary dsh-composer-send"
            :title="primaryStops ? '停止生成' : running ? (sendMode === 'steer' ? '插话发送' : '排队发送') : '发送消息'"
            :aria-label="primaryStops ? '停止生成' : running ? (sendMode === 'steer' ? '插话发送' : '排队发送') : '发送消息'"
            :disabled="primaryDisabled"
            @mousedown.prevent
            @click="onPrimaryClick"
          >
            <svg v-if="primaryStops" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
            </svg>
            <svg v-else viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
            </svg>
          </button>
        </div>
      </div>
    </div>

    <!-- Image Lightbox Preview -->
    <div
      v-if="previewImage?.previewUrl"
      class="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
      @click="previewImage = null"
    >
      <img
        :src="previewImage.previewUrl"
        :alt="previewImage.name"
        class="max-w-full max-h-full rounded-xl shadow-2xl object-contain"
        @click.stop
      />
    </div>
  </div>
</template>

<style scoped>
.dsh-composer-root {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 100%;
}

.dsh-composer-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  padding: 8px 4px 2px;
  border-radius: 22px;
  background: #1f1f1f;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 2px 10px -2px rgba(0, 0, 0, 0.08);
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

:global(:root[data-theme="light"]) .dsh-composer-card {
  background: #ffffff;
  border-color: rgba(20, 20, 20, 0.10);
}

.dsh-composer-card:focus-within,
.dsh-composer-card.is-drag-active {
  border-color: var(--color-studio-accent, #6567CE);
}

.dsh-composer-card.is-drag-active {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-studio-accent, #6567CE) 35%, transparent);
}

.dsh-composer-overlay-anchor {
  position: absolute;
  inset: 0 0 auto;
  height: 0;
  z-index: 30;
}

.dsh-composer-menu {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 8px;
}

.dsh-attachment-rail {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px 0;
  overflow-x: auto;
}

.dsh-composer-scroll {
  max-height: 18rem;
  overflow-y: auto;
  margin-right: 4px;
}

.dsh-composer-input {
  display: block;
  width: 100%;
  min-height: 36px;
  padding: 4px 10px 0 14px;
  border: 0;
  background: transparent;
  line-height: 1.6;
  resize: none;
  outline: none;
  overflow: hidden;
}

.dsh-composer-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 2px 8px 6px;
  min-width: 0;
}

.dsh-composer-tools,
.dsh-composer-modes,
.dsh-composer-trailing {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dsh-composer-trailing {
  flex: none;
  margin-left: auto;
}

.dsh-composer-add {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  color: rgb(207, 211, 214);
  cursor: pointer;
}

.dsh-composer-add:hover {
  background: rgba(255, 255, 255, 0.12);
  color: rgb(249, 250, 251);
}

:global(:root[data-theme="light"]) .dsh-composer-add {
  background: rgba(20, 20, 20, 0.05);
  color: rgb(97, 102, 107);
}

:global(:root[data-theme="light"]) .dsh-composer-add:hover {
  background: rgba(20, 20, 20, 0.08);
  color: rgb(15, 17, 21);
}

.dsh-composer-chip {
  height: 28px;
  padding: 0 10px;
  border-radius: 0.5rem;
  font-size: 0.75rem;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.dsh-composer-primary {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 999px;
  cursor: pointer;
  transition: opacity 120ms ease;
}

.dsh-composer-send {
  background: var(--color-studio-ink, #EFF1F2);
  color: var(--color-studio-bg, #0F0F0F);
}

.dsh-composer-primary:hover:not(:disabled) {
  opacity: 0.9;
}

.dsh-composer-primary:disabled {
  opacity: 0.4;
  cursor: default;
}

@media (max-width: 767px) {
  .dsh-composer-add {
    width: 34px;
    height: 34px;
  }

  .dsh-composer-primary {
    width: 36px;
    height: 36px;
  }

  .dsh-composer-add > svg,
  .dsh-composer-primary > svg {
    width: 18px;
    height: 18px;
  }
}
</style>
