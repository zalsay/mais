import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getKeyboardViewportHeight, isMobileKeyboardVisible } from '../src/utils/responsive.js'
import { isInMobileOpenZone } from '../src/utils/mobileSwipe.js'

describe('mobile keyboard viewport', () => {
  it('fits the workspace to the visible height when the onscreen keyboard covers it', () => {
    expect(getKeyboardViewportHeight(false, 780, { height: 424.6, scale: 1 })).toBe(425)
    expect(isMobileKeyboardVisible(false, 780, { height: 425, scale: 1 }, true)).toBe(true)
  })

  it('uses the normal CSS viewport once the keyboard closes or content has already resized', () => {
    expect(getKeyboardViewportHeight(false, 780, { height: 780, scale: 1 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 425, { height: 425, scale: 1 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 780, { height: 730, scale: 1 })).toBeUndefined()
    expect(isMobileKeyboardVisible(false, 780, { height: 425, scale: 1 }, false)).toBe(false)
    expect(isMobileKeyboardVisible(false, 780, { height: 700, scale: 1 }, true)).toBe(false)
  })

  it('does not shrink the desktop layout or change the layout during pinch zoom', () => {
    expect(getKeyboardViewportHeight(true, 780, { height: 420, scale: 1 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 780, { height: 420, scale: 2 })).toBeUndefined()
    expect(getKeyboardViewportHeight(false, 780, null)).toBeUndefined()
    expect(isMobileKeyboardVisible(true, 780, { height: 420, scale: 1 }, true)).toBe(false)
    expect(isMobileKeyboardVisible(false, 780, { height: 420, scale: 2 }, true)).toBe(false)
  })
})

describe('cc-sandbox mobile dedicated shell & swipe contracts', () => {
  it('reserves 0..11px for system back gestures and opens left drawer within 12..36px', () => {
    expect(isInMobileOpenZone('left', 5, 390)).toBe(false)
    expect(isInMobileOpenZone('left', 12, 390)).toBe(true)
    expect(isInMobileOpenZone('left', 28, 390)).toBe(true)
    expect(isInMobileOpenZone('left', 36, 390)).toBe(true)
    expect(isInMobileOpenZone('left', 50, 390)).toBe(false)
  })

  it('renders dedicated mobile bottom nav, unified topbars, bottom sheets, and mobile account overview', async () => {
    const app = await readFile(resolve(process.cwd(), 'packages/web-ui/src/App.vue'), 'utf8')
    const bottomNav = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/MobileBottomNav.vue'), 'utf8')
    const botView = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/BotWorkspaceView.vue'), 'utf8')
    const select = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/StudioSelect.vue'), 'utf8')
    const account = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/PersonalCenterPage.vue'), 'utf8')

    expect(app).toContain('<MobileBottomNav')
    expect(bottomNav).toContain("id: 'todos', label: '待办'")
    expect(bottomNav).toContain("id: 'bot', label: '对话'")
    expect(bottomNav).toContain("id: 'workspace', label: '工作台'")
    expect(bottomNav).toContain("id: 'account', label: '我的'")
    expect(botView).toContain('mobile-topbar--overlay')
    expect(botView).toContain('dsb-composer-mobile-bar')
    expect(botView).toContain('dsb-model-btn dsb-model-btn--mobile')
    expect(botView).toContain('joinedBotModelDisplayOptions')
    expect(botView).toContain('insertCoordinatorMention')
    expect(botView).toContain('createMobilePaneSwipeHandlers')
    expect(botView).toMatch(/@media \(max-width: 767px\)[\s\S]*\.dsb-composer-tools[\s\S]*\.dsb-composer-trailing\s*\{\s*display:\s*none;/)
    expect(select).toContain('mobile-bottom-sheet')
    expect(account).toContain('aria-label="账户概览"')
    expect(account).toMatch(/<section aria-label="设置项" class="[^"]*\bshrink-0\b[^"]*"/)
    expect(account).toMatch(/<section aria-label="账户概览" class="[^"]*\bshrink-0\b[^"]*"/)
  })
})
