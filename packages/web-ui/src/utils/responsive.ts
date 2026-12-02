export function getKeyboardViewportHeight(
  desktop: boolean,
  layoutHeight: number,
  visualViewport: Pick<VisualViewport, 'height' | 'scale'> | null,
): number | undefined {
  // A small gap can be browser chrome. Only override CSS for a substantial, unzoomed occlusion.
  if (desktop || visualViewport?.scale !== 1 || layoutHeight - visualViewport.height <= 80) return
  return Math.round(visualViewport.height)
}
