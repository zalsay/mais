export function getKeyboardViewportHeight(
  desktop: boolean,
  layoutHeight: number,
  visualViewport: Pick<VisualViewport, 'height' | 'scale'> | null,
): number | undefined {
  // A small gap can be browser chrome. Only override CSS for a substantial, unzoomed occlusion.
  if (desktop || visualViewport?.scale !== 1 || layoutHeight - visualViewport.height <= 80) return
  return Math.round(visualViewport.height)
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
}

/**
 * Determine whether the soft keyboard is covering the mobile viewport (cc-sandbox MOBILE-04).
 * Requires narrow layout, unzoomed scale, an editable control focused, and >25% height reduction
 * (or substantial visual occlusion relative to baseline height).
 */
export function isMobileKeyboardVisible(
  desktop: boolean,
  baselineHeight: number,
  visualViewport: Pick<VisualViewport, 'height' | 'scale'> | null,
  editableFocused: boolean,
): boolean {
  if (desktop || !editableFocused || !visualViewport || visualViewport.scale !== 1) return false
  if (baselineHeight <= 0) return false
  return baselineHeight - visualViewport.height > Math.max(120, baselineHeight * 0.25)
}
