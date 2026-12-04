<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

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
  disabled?: boolean
  ariaLabel?: string
  title?: string
  variant?: 'field' | 'compact' | 'ghost' | 'icon'
  icon?: string
  triggerClass?: string
  activeIndicator?: boolean
  optionsDisabled?: boolean
  placement?: 'auto' | 'top' | 'bottom'
  align?: 'stretch' | 'left' | 'right'
  menuMinWidthClass?: string
}>(), {
  placeholder: '请选择',
  disabled: false,
  variant: 'field',
  icon: 'auto_awesome',
  optionsDisabled: false,
  placement: 'auto',
  align: 'stretch',
  menuMinWidthClass: 'min-w-[11rem]',
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
  change: [value: string]
}>()

const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const listRef = ref<HTMLElement | null>(null)
const open = ref(false)
const resolvedPlacement = ref<'top' | 'bottom'>('bottom')
const highlightedIndex = ref(-1)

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
  if (props.disabled || props.options.length === 0) return
  resolvedPlacement.value = resolveMenuPlacement()
  const currentIdx = props.optionsDisabled
    ? -1
    : props.options.findIndex(opt => opt.value === props.modelValue && !opt.disabled)
  highlightedIndex.value = currentIdx >= 0 ? currentIdx : firstEnabledIndex()
  open.value = true
  triggerRef.value?.focus()
  void nextTick(scrollHighlightedIntoView)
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
  closeMenu(true)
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
    closeMenu(true)
    return
  }
  if (event.key === 'Tab') {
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
  if (event.target instanceof Node && rootRef.value?.contains(event.target)) return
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
  <div ref="rootRef" class="relative min-w-0" :class="variant === 'field' ? 'w-full' : 'inline-block max-w-full'">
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

    <div
      v-if="open"
      ref="listRef"
      role="listbox"
      :aria-label="ariaLabel || title || placeholder"
      class="studio-dropdown-panel absolute z-50 max-h-64 overflow-y-auto overscroll-contain p-1.5"
      :class="menuPositionClasses"
    >
      <slot name="menu-header" />
      <template v-for="bucket in groupedOptions" :key="bucket.group ?? '__default__'">
        <div
          v-if="bucket.group"
          class="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-studio-muted"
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
          class="flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          :class="option.value === modelValue
            ? 'bg-studio-accent-soft text-studio-accent font-medium'
            : index === highlightedIndex
              ? 'bg-studio-bg/70 text-studio-ink'
              : 'text-studio-ink hover:bg-studio-bg/60'"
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
  </div>
</template>
