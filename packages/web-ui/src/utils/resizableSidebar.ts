import { computed, ref, type Ref } from 'vue'

export interface ResizableSidebarOptions {
  readonly storageKey: string
  readonly defaultWidth: number
  readonly minWidth?: number
  readonly maxRatio?: number
  readonly containerEl?: Ref<HTMLElement | null>
  readonly sidebarEl: Ref<HTMLElement | null>
  readonly isDisabled?: () => boolean
  readonly cssVar?: string
}

export function useResizableSidebar(options: ResizableSidebarOptions) {
  const minWidth = options.minWidth ?? 220
  const maxRatio = options.maxRatio ?? 0.5
  const cssVar = options.cssVar ?? '--resizable-sidebar-width'

  const resizing = ref(false)
  const sidebarWidth = ref<number>(loadInitialWidth())

  function loadInitialWidth(): number {
    if (typeof window === 'undefined') return options.defaultWidth
    try {
      const raw = Number(localStorage.getItem(options.storageKey))
      if (Number.isFinite(raw) && raw >= minWidth) return Math.round(raw)
    } catch {
      // Ignore storage read failures.
    }
    return options.defaultWidth
  }

  function maxWidth(): number {
    if (typeof window === 'undefined') return Math.max(minWidth, 640)
    const container = options.containerEl?.value ?? options.sidebarEl.value?.parentElement
    const totalWidth = container?.clientWidth || window.innerWidth || 1280
    return Math.max(minWidth, Math.floor(totalWidth * maxRatio))
  }

  function clampWidth(width: number): number {
    return Math.min(maxWidth(), Math.max(minWidth, Math.round(width)))
  }

  function persistWidth(width: number): void {
    if (typeof window === 'undefined') return
    try {
      localStorage.setItem(options.storageKey, String(width))
    } catch {
      // Ignore storage write failures.
    }
  }

  const sidebarStyle = computed<Record<string, string>>(() => ({
    [cssVar]: `${clampWidth(sidebarWidth.value)}px`,
  }))

  let stopListeners: (() => void) | undefined

  function stopResize(): void {
    stopListeners?.()
    stopListeners = undefined
    if (resizing.value) {
      resizing.value = false
      persistWidth(sidebarWidth.value)
    }
    if (typeof document !== 'undefined') {
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
  }

  function startResize(event: PointerEvent): void {
    if (options.isDisabled?.() || event.button !== 0) return
    event.preventDefault()
    stopResize()
    resizing.value = true
    if (typeof document !== 'undefined') {
      document.body.style.userSelect = 'none'
      document.body.style.cursor = 'col-resize'
    }
    const leftEdge = options.sidebarEl.value?.getBoundingClientRect().left ?? 0
    const updateFromClientX = (clientX: number) => {
      sidebarWidth.value = clampWidth(clientX - leftEdge)
    }
    updateFromClientX(event.clientX)
    const onMove = (moveEvent: PointerEvent) => updateFromClientX(moveEvent.clientX)
    const onEnd = () => stopResize()
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
    stopListeners = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
    }
  }

  function resetWidth(): void {
    sidebarWidth.value = options.defaultWidth
    persistWidth(options.defaultWidth)
  }

  function onResizerKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      sidebarWidth.value = clampWidth(sidebarWidth.value - 16)
      persistWidth(sidebarWidth.value)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      sidebarWidth.value = clampWidth(sidebarWidth.value + 16)
      persistWidth(sidebarWidth.value)
    }
  }

  return {
    minWidth,
    resizing,
    sidebarWidth,
    sidebarStyle,
    maxWidth,
    startResize,
    stopResize,
    resetWidth,
    onResizerKeydown,
  }
}
