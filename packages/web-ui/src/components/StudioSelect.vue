<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useSlots, watch } from 'vue'
import { serverThemeStyle } from '../utils/botCatalog.js'

export interface StudioSelectOption {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly disabled?: boolean
  readonly group?: string
}

const props = withDefaults(defineProps<{
  modelValue: string
  options: ReadonlyArray<StudioSelectOption>
  placeholder?: string
  modelsTitle?: string
  disabled?: boolean
  ariaLabel?: string
  title?: string
  variant?: 'field' | 'compact' | 'ghost' | 'icon' | 'pill'
  icon?: string
  triggerClass?: string
  activeIndicator?: boolean
  optionsDisabled?: boolean
  sliderAvailable?: boolean
  placement?: 'auto' | 'top' | 'bottom'
  align?: 'stretch' | 'left' | 'right'
  menuMinWidthClass?: string
  accentColor?: string | null
}>(), {
  placeholder: '请选择',
  modelsTitle: '选择模型',
  disabled: false,
  variant: 'field',
  icon: 'auto_awesome',
  optionsDisabled: false,
  sliderAvailable: undefined,
  placement: 'auto',
  align: 'stretch',
  menuMinWidthClass: 'min-w-[11rem]',
  accentColor: undefined,
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  change: [value: string]
}>()

const slots = useSlots()
const hasSliderView = computed(() => Boolean(slots.slider) && props.sliderAvailable !== false)
const panelThemeStyle = computed(() => serverThemeStyle(props.accentColor))

const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const listRef = ref<HTMLElement | null>(null)
const open = ref(false)
const panelView = ref<'slider' | 'models'>('models')
const isMobile = ref(false)
const resolvedPlacement = ref<'top' | 'bottom'>('bottom')
const highlightedIndex = ref(-1)
let mobileMedia: MediaQueryList | undefined

const syncIsMobile = () => {
  isMobile.value = mobileMedia?.matches ?? false
}

onMounted(() => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
  mobileMedia = window.matchMedia('(max-width: 767px)')
  syncIsMobile()
  mobileMedia.addEventListener('change', syncIsMobile)
})

const selectedOption = computed(() =>
  props.options.find(opt => opt.value === props.modelValue),
)

const displayLabel = computed(() => selectedOption.value?.label || props.placeholder)

interface GroupedEntries {
  readonly group?: string
  readonly items: Array<{ readonly option: StudioSelectOption; readonly index: number }>
}

const groupedOptions = computed<GroupedEntries[]>(() => {
  const groups: GroupedEntries[] = []
  const byName = new Map<string | undefined, GroupedEntries>()
  props.options.forEach((option, index) => {
    const key = option.group
    let bucket = byName.get(key)
    if (!bucket) {
      bucket = { group: key, items: [] }
      byName.set(key, bucket)
      groups.push(bucket)
    }
    bucket.items.push({ option, index })
  })
  return groups
})

function firstEnabledIndex(): number {
  if (props.optionsDisabled) return -1
  return props.options.findIndex(opt => !opt.disabled)
}

function findNextEnabled(start: number, step: 1 | -1): number {
  if (props.optionsDisabled) return -1
  const len = props.options.length
  if (len === 0) return -1
  for (let offset = 1; offset <= len; offset++) {
    const idx = (start + offset * step + len) % len
    if (!props.options[idx]?.disabled) return idx
  }
  return -1
}

function resolveMenuPlacement(): 'top' | 'bottom' {
  if (props.placement === 'top' || props.placement === 'bottom') return props.placement
  const rect = triggerRef.value?.getBoundingClientRect()
  if (!rect || typeof window === 'undefined') return 'bottom'
  const spaceBelow = window.innerHeight - rect.bottom
  const spaceAbove = rect.top
  return spaceBelow < 240 && spaceAbove > spaceBelow ? 'top' : 'bottom'
}

function scrollHighlightedIntoView(): void {
  const listEl = listRef.value
  if (!listEl || highlightedIndex.value < 0) return
  const target = listEl.querySelector<HTMLElement>(`[data-option-index="${highlightedIndex.value}"]`)
  target?.scrollIntoView({ block: 'nearest' })
}

function openMenu(): void {
  if (props.disabled || (!hasSliderView.value && props.options.length === 0)) return
  resolvedPlacement.value = resolveMenuPlacement()
  panelView.value = hasSliderView.value ? 'slider' : 'models'
  const currentIdx = props.optionsDisabled
    ? -1
    : props.options.findIndex(opt => opt.value === props.modelValue && !opt.disabled)
  highlightedIndex.value = currentIdx >= 0 ? currentIdx : firstEnabledIndex()
  open.value = true
  triggerRef.value?.focus()
  void nextTick(scrollHighlightedIntoView)
}

function openModelsView(): void {
  panelView.value = 'models'
  triggerRef.value?.focus()
  const currentIdx = props.optionsDisabled
    ? -1
    : props.options.findIndex(opt => opt.value === props.modelValue && !opt.disabled)
  highlightedIndex.value = currentIdx >= 0 ? currentIdx : firstEnabledIndex()
  void nextTick(scrollHighlightedIntoView)
}

function backToSliderView(): void {
  if (hasSliderView.value) {
    panelView.value = 'slider'
  }
}

function closeMenu(restoreFocus = false): void {
  if (!open.value) return
  open.value = false
  if (restoreFocus) triggerRef.value?.focus()
}

function toggleMenu(): void {
  if (open.value) closeMenu()
  else openMenu()
}

function selectOption(option: StudioSelectOption): void {
  if (option.disabled || props.optionsDisabled) return
  if (hasSliderView.value) {
    panelView.value = 'slider'
  } else {
    closeMenu(true)
  }
  if (option.value !== props.modelValue) {
    emit('update:modelValue', option.value)
    emit('change', option.value)
  }
}

function onTriggerKeydown(event: KeyboardEvent): void {
  if (props.disabled) return
  if (!open.value) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault()
      openMenu()
    }
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (hasSliderView.value && panelView.value === 'models') {
      backToSliderView()
    } else {
      closeMenu(true)
    }
    return
  }
  if (event.key === 'Tab') {
    if (!event.shiftKey && hasSliderView.value && panelView.value === 'slider') {
      const control = listRef.value?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)')
      if (control) {
        event.preventDefault()
        control.focus()
        return
      }
    }
    closeMenu()
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    highlightedIndex.value = findNextEnabled(highlightedIndex.value, 1)
    void nextTick(scrollHighlightedIntoView)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    highlightedIndex.value = findNextEnabled(highlightedIndex.value < 0 ? 0 : highlightedIndex.value, -1)
    void nextTick(scrollHighlightedIntoView)
  } else if (event.key === 'Home') {
    event.preventDefault()
    highlightedIndex.value = firstEnabledIndex()
    void nextTick(scrollHighlightedIntoView)
  } else if (event.key === 'End') {
    event.preventDefault()
    if (!props.optionsDisabled) {
      for (let i = props.options.length - 1; i >= 0; i--) {
        if (!props.options[i]?.disabled) {
          highlightedIndex.value = i
          break
        }
      }
    }
    void nextTick(scrollHighlightedIntoView)
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const picked = props.options[highlightedIndex.value]
    if (picked && !picked.disabled && !props.optionsDisabled) selectOption(picked)
  }
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!open.value) return
  if (
    event.target instanceof Node
    && (rootRef.value?.contains(event.target) || listRef.value?.contains(event.target))
  ) {
    return
  }
  closeMenu()
}

watch(open, (isOpen) => {
  if (typeof document === 'undefined') return
  if (isOpen) {
    document.addEventListener('pointerdown', onDocumentPointerDown)
  } else {
    document.removeEventListener('pointerdown', onDocumentPointerDown)
  }
})

watch(() => props.disabled, (isDisabled) => {
  if (isDisabled) closeMenu()
})

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('pointerdown', onDocumentPointerDown)
  }
  mobileMedia?.removeEventListener('change', syncIsMobile)
})

const triggerClasses = computed(() => {
  if (props.variant === 'icon') {
    return [
      'inline-flex items-center justify-center shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/55 disabled:opacity-45 disabled:cursor-not-allowed',
      props.triggerClass || [
        'mobile-tap size-7 rounded-lg border',
        open.value || props.activeIndicator
          ? 'border-studio-accent/45 bg-studio-accent-soft text-studio-accent'
          : 'border-transparent bg-transparent text-studio-muted hover:text-studio-ink hover:bg-studio-panel/80',
      ],
    ]
  }
  const base = 'inline-flex items-center justify-between gap-1.5 rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-studio-accent/55 disabled:opacity-55 disabled:cursor-not-allowed min-w-0 max-w-full'
  if (props.variant === 'ghost') {
    return [
      base,
      'h-7 px-2 text-[13px] font-medium',
      open.value
        ? 'border-studio-accent/55 bg-studio-accent-soft text-studio-ink'
        : 'border-transparent bg-transparent text-studio-muted hover:text-studio-ink hover:bg-studio-accent-soft',
    ]
  }
  if (props.variant === 'pill') {
    return [
      base,
      'h-8 px-2.5 rounded-full text-xs font-medium border-transparent bg-transparent text-studio-muted hover:text-studio-ink hover:bg-studio-panel/75',
      props.triggerClass,
    ]
  }
  if (props.variant === 'compact') {
    return [
      base,
      'mobile-tap h-8 aurora-surface px-2.5 text-xs text-studio-ink',
      open.value ? 'border-studio-accent ring-2 ring-studio-accent/25' : 'border-studio-border hover:border-studio-accent/55',
    ]
  }
  return [
    base,
    'mobile-tap h-9 w-full aurora-surface px-3 text-xs md:text-sm text-studio-ink',
    open.value ? 'border-studio-accent ring-2 ring-studio-accent/25' : 'border-studio-border hover:border-studio-accent/55',
  ]
})

const menuPositionClasses = computed(() => {
  const vertical = resolvedPlacement.value === 'top' ? 'bottom-full mb-1.5' : 'top-full mt-1.5'
  const horizontal = props.align === 'right'
    ? 'right-0'
    : props.align === 'left'
      ? 'left-0'
      : 'left-0 right-0'
  return [vertical, horizontal, props.align === 'stretch' ? 'w-full' : props.menuMinWidthClass]
})
</script>

<template>
  <div ref="rootRef" class="relative min-w-0" :class="variant === 'field' ? 'w-full' : 'inline-flex items-center max-w-full'">
    <button
      ref="triggerRef"
      type="button"
      role="combobox"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-label="ariaLabel"
      :title="title || (variant === 'icon' ? `模型：${displayLabel}` : displayLabel)"
      :disabled="disabled"
      :class="triggerClasses"
      @click="toggleMenu"
      @keydown="onTriggerKeydown"
    >
      <template v-if="variant === 'icon'">
        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">{{ icon }}</span>
      </template>
      <template v-else-if="variant === 'pill'">
        <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm shrink-0 text-studio-accent">{{ icon }}</span>
        <span class="min-w-0 truncate text-left text-studio-ink/90">
          {{ displayLabel }}
        </span>
        <span
          aria-hidden="true"
          class="material-symbols-outlined ui-icon-sm shrink-0 text-studio-muted transition-transform duration-150"
          :class="open ? 'rotate-180 text-studio-accent' : undefined"
        >
          expand_more
        </span>
      </template>
      <template v-else>
        <span class="min-w-0 truncate text-left" :class="!selectedOption ? 'text-studio-muted' : undefined">
          {{ displayLabel }}
        </span>
        <span
          aria-hidden="true"
          class="material-symbols-outlined ui-icon-sm shrink-0 text-studio-muted transition-transform duration-150"
          :class="open ? 'rotate-180 text-studio-accent' : undefined"
        >
          expand_more
        </span>
      </template>
    </button>

    <!-- Desktop floating dropdown -->
    <div
      v-if="open && !isMobile"
      ref="listRef"
      role="listbox"
      :aria-label="ariaLabel || title || placeholder"
      class="studio-dropdown-panel absolute z-50 flex max-h-80 flex-col overflow-hidden"
      :class="[
        menuPositionClasses,
        slots.slider ? 'studio-dropdown-panel--model' : undefined,
        hasSliderView && align !== 'stretch' ? 'min-w-[270px]' : undefined,
      ]"
      :style="panelThemeStyle"
    >
      <div v-if="hasSliderView && panelView === 'slider'" class="p-4" @keydown.esc.stop.prevent="closeMenu(true)">
        <slot
          name="slider"
          :open-models="openModelsView"
          :selected-label="selectedOption?.label || placeholder"
        />
      </div>

      <template v-else>
        <div
          v-if="hasSliderView"
          class="flex shrink-0 items-center justify-between gap-2 px-3 pt-2.5 pb-1"
        >
          <button
            type="button"
            class="inline-flex items-center gap-0.5 rounded-lg px-1 py-0.5 text-xs font-medium text-studio-muted transition-colors hover:text-studio-ink"
            @mousedown.prevent
            @click.stop="backToSliderView"
          >
            <span aria-hidden="true" class="material-symbols-outlined text-[15px]">chevron_left</span>
            <span>{{ modelsTitle }}</span>
          </button>
          <slot name="menu-actions" />
        </div>
        <div v-if="$slots['menu-header']" class="shrink-0 px-2 pt-1">
          <slot name="menu-header" />
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          <template v-for="bucket in groupedOptions" :key="bucket.group ?? '__default__'">
            <div
              v-if="bucket.group"
              class="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-studio-muted"
            >
              {{ bucket.group }}
            </div>
            <button
              v-for="{ option, index } in bucket.items"
              :key="option.value"
              type="button"
              role="option"
              :data-option-index="index"
              :aria-selected="option.value === modelValue"
              :disabled="option.disabled || optionsDisabled"
              class="flex w-full items-center justify-between gap-2.5 rounded-xl px-3 py-2 text-left transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
              :class="[
                hasSliderView ? 'text-[13.5px]' : 'text-xs',
                option.value === modelValue
                  ? 'font-medium text-studio-ink'
                  : index === highlightedIndex
                    ? 'bg-[color-mix(in_srgb,var(--bt-ink,var(--color-studio-ink))_8%,transparent)] text-studio-ink'
                    : 'text-studio-ink/90 hover:bg-[color-mix(in_srgb,var(--bt-ink,var(--color-studio-ink))_8%,transparent)]',
              ]"
              @mouseenter="highlightedIndex = index"
              @mousedown.prevent
              @click="selectOption(option)"
            >
              <span class="min-w-0 flex-1">
                <span class="block truncate">{{ option.label }}</span>
                <span v-if="option.description" class="mt-0.5 block truncate text-[11px] text-studio-muted">
                  {{ option.description }}
                </span>
              </span>
              <span
                v-if="option.value === modelValue"
                aria-hidden="true"
                class="material-symbols-outlined ui-icon-sm shrink-0 text-studio-accent"
              >
                check
              </span>
            </button>
          </template>
        </div>
        <div v-if="$slots['menu-footer']" class="shrink-0 border-t border-studio-border/60 px-2.5 py-2">
          <slot name="menu-footer" />
        </div>
      </template>
    </div>

    <!-- Mobile cc-sandbox bottom sheet picker -->
    <Teleport to="body">
      <div
        v-if="open && isMobile"
        class="mobile-sheet-scrim"
        @click.self="closeMenu(true)"
      >
        <div
          ref="listRef"
          role="listbox"
          aria-modal="true"
          :aria-label="ariaLabel || title || placeholder"
          class="mobile-bottom-sheet"
          :style="panelThemeStyle"
        >
          <div class="mobile-sheet-handle" aria-hidden="true" />

          <div v-if="hasSliderView && panelView === 'slider'" class="relative px-5 pt-2 pb-5" @keydown.esc.stop.prevent="closeMenu(true)">
            <button
              type="button"
              aria-label="关闭选项列表"
              class="mobile-header-disc studio-sheet-close"
              @click="closeMenu(true)"
            >
              <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
            </button>
            <slot
              name="slider"
              :open-models="openModelsView"
              :selected-label="selectedOption?.label || placeholder"
            />
          </div>

          <template v-else>
            <div class="flex items-center justify-between gap-3 px-4 py-2">
              <div class="flex min-w-0 items-center gap-2">
                <button
                  v-if="hasSliderView"
                  type="button"
                  aria-label="返回思考深度"
                  class="mobile-header-disc"
                  @click="backToSliderView"
                >
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">chevron_left</span>
                </button>
                <div class="min-w-0">
                  <div class="truncate text-sm font-semibold text-studio-ink">
                    {{ hasSliderView ? modelsTitle : (ariaLabel || placeholder) }}
                  </div>
                  <div v-if="!hasSliderView && selectedOption" class="truncate text-[11px] text-studio-muted">
                    当前：{{ selectedOption.label }}
                  </div>
                </div>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <slot name="menu-actions" />
                <button
                  type="button"
                  aria-label="关闭选项列表"
                  class="mobile-header-disc"
                  @click="closeMenu(true)"
                >
                  <span aria-hidden="true" class="material-symbols-outlined ui-icon-sm">close</span>
                </button>
              </div>
            </div>
            <div v-if="$slots['menu-header']" class="px-3">
              <slot name="menu-header" />
            </div>
            <div class="mobile-scroll-hidden flex-1 overflow-y-auto overscroll-contain px-3 pb-3">
              <template v-for="bucket in groupedOptions" :key="bucket.group ?? '__default__'">
                <div
                  v-if="bucket.group"
                  class="px-3 pt-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-studio-muted"
                >
                  {{ bucket.group }}
                </div>
                <button
                  v-for="{ option, index } in bucket.items"
                  :key="option.value"
                  type="button"
                  role="option"
                  :data-option-index="index"
                  :aria-selected="option.value === modelValue"
                  :disabled="option.disabled || optionsDisabled"
                  class="flex w-full min-h-[48px] items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                  :class="option.value === modelValue
                    ? 'font-medium text-studio-ink bg-[color-mix(in_srgb,var(--bt-ink,var(--color-studio-ink))_8%,transparent)]'
                    : 'text-studio-ink/90 active:bg-[color-mix(in_srgb,var(--bt-ink,var(--color-studio-ink))_8%,transparent)]'"
                  @click="selectOption(option)"
                >
                  <span class="min-w-0 flex-1">
                    <span class="block truncate">{{ option.label }}</span>
                    <span v-if="option.description" class="mt-0.5 block truncate text-xs text-studio-muted">
                      {{ option.description }}
                    </span>
                  </span>
                  <span
                    v-if="option.value === modelValue"
                    aria-hidden="true"
                    class="material-symbols-outlined ui-icon-sm shrink-0 text-studio-accent"
                  >
                    check
                  </span>
                </button>
              </template>
            </div>
            <div v-if="$slots['menu-footer']" class="shrink-0 border-t border-studio-border/60 px-4 pt-2.5 pb-2">
              <slot name="menu-footer" />
            </div>
          </template>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.studio-sheet-close {
  position: absolute;
  top: 4px;
  right: 16px;
  z-index: 2;
}
</style>
