export interface MobileSwipeOptions {
  readonly side: 'left' | 'right'
  readonly isEnabled: () => boolean
  readonly isOpen: () => boolean
  readonly onOpen: () => void
  readonly onClose: () => void
}

const SYSTEM_EDGE = 12
const OPEN_ZONE = 36
const MIN_SWIPE = 64
const NO_SWIPE_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="slider"], [role="menu"], [aria-modal="true"], [data-pane-swipe-ignore]'

function blocksSwipe(target: Element, boundary: HTMLElement): boolean {
  if (
    target.closest(NO_SWIPE_SELECTOR)
    || target.closest('[data-keyboard-open="true"]')
    || (typeof window !== 'undefined' && (window.visualViewport?.scale ?? 1) > 1)
  ) {
    return true
  }
  for (let node: Element | null = target; node && node !== boundary; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && typeof getComputedStyle === 'function') {
      const overflowX = getComputedStyle(node).overflowX
      if (overflowX === 'auto' || overflowX === 'scroll') return true
    }
  }
  return false
}

export function isInMobileOpenZone(side: 'left' | 'right', clientX: number, viewportWidth: number): boolean {
  const edgeDistance = side === 'left' ? clientX : viewportWidth - clientX
  return edgeDistance >= SYSTEM_EDGE && edgeDistance <= OPEN_ZONE
}

/**
 * Single-touch edge swipe recognizer matching cc-sandbox MOBILE-02:
 * opens from 12..36 CSS px off the viewport edge (reserving 0..12px for OS back gesture),
 * closes on opposite swipe inside the drawer, and yields to vertical scrolling or horizontal scrollers.
 */
export function createMobilePaneSwipeHandlers(options: MobileSwipeOptions) {
  let start: { id: number; x: number; y: number; open: boolean } | null = null

  return {
    onTouchstart(event: TouchEvent): void {
      start = null
      const target = event.target
      const container = event.currentTarget as HTMLElement | null
      if (
        !options.isEnabled()
        || event.touches.length !== 1
        || !(target instanceof Element)
        || !container
        || !container.contains(target)
        || blocksSwipe(target, container)
      ) {
        return
      }
      const touch = event.touches[0]
      if (!touch) return
      const open = options.isOpen()
      if (!open && !isInMobileOpenZone(options.side, touch.clientX, window.innerWidth)) return
      start = { id: touch.identifier, x: touch.clientX, y: touch.clientY, open }
    },
    onTouchmove(event: TouchEvent): void {
      if (!start) return
      const touch = event.touches[0]
      if (event.touches.length !== 1 || !touch || touch.identifier !== start.id) {
        start = null
        return
      }
      const vertical = Math.abs(touch.clientY - start.y)
      if (vertical > 12 && vertical >= Math.abs(touch.clientX - start.x)) {
        start = null
      }
    },
    onTouchcancel(): void {
      start = null
    },
    onTouchend(event: TouchEvent): void {
      const first = start
      start = null
      const target = event.target
      const container = event.currentTarget as HTMLElement | null
      if (
        !options.isEnabled()
        || !first
        || first.open !== options.isOpen()
        || event.touches.length > 0
        || event.changedTouches.length !== 1
        || !(target instanceof Element)
        || !container
        || blocksSwipe(target, container)
      ) {
        return
      }
      const touch = event.changedTouches[0]
      if (!touch || touch.identifier !== first.id) return
      const dx = touch.clientX - first.x
      const dy = Math.abs(touch.clientY - first.y)
      if (Math.abs(dx) < MIN_SWIPE || Math.abs(dx) < 1.5 * dy) return
      const towardCenter = options.side === 'left' ? dx > 0 : dx < 0
      if (!first.open && towardCenter) options.onOpen()
      if (first.open && !towardCenter) options.onClose()
    },
  }
}
