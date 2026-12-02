import { describe, expect, it } from 'vitest'
import { getKeyboardViewportHeight } from '../src/utils/responsive.js'

describe('mobile keyboard viewport', () => {
  it('fits the workspace to the visible height when the onscreen keyboard covers it', () => {
    expect(getKeyboardViewportHeight(false, 780, { height: 424.6, scale: 1 })).toBe(425)
  })

  it('uses the normal CSS viewport once the keyboard closes or content has already resized', () => {
    expect(getKeyboardViewportHeight(false, 780, { height: 780, scale: 1 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 425, { height: 425, scale: 1 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 780, { height: 730, scale: 1 })).toBeUndefined()
  })

  it('does not shrink the desktop layout or change the layout during pinch zoom', () => {
    expect(getKeyboardViewportHeight(true, 780, { height: 420, scale: 1 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 780, { height: 420, scale: 2 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 780, null)).toBeUndefined()
  })
})
