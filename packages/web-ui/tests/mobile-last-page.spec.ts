import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  CENTER_SECTION_IDS,
  MOBILE_CENTER_SECTION_KEY,
  MOBILE_LAST_PAGE_KEY,
  loadMobileCenterSection,
  loadMobileLastPage,
  matchesMobileLayout,
  saveMobileCenterSection,
  saveMobileLastPage,
  type MobilePageStorage,
} from '../src/utils/mobileLastPage.js'

function makeStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}))
  const storage: MobilePageStorage = {
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v) },
    removeItem: k => { map.delete(k) },
  }
  return { storage, map }
}

describe('mobile last page persistence', () => {
  it('round-trips tab, group, session, subOpen and username across reloads', () => {
    const { storage } = makeStorage()
    saveMobileLastPage({
      tab: 'workspace',
      groupId: 'group-1',
      session: { serverId: 'node-a', sessionId: 'sess-1' },
      subOpen: false,
      username: 'alice',
    }, storage)

    expect(loadMobileLastPage(storage)).toEqual({
      tab: 'workspace',
      groupId: 'group-1',
      session: { serverId: 'node-a', sessionId: 'sess-1' },
      subOpen: false,
      username: 'alice',
    })

    saveMobileLastPage({
      tab: 'account',
      groupId: null,
      session: null,
      subOpen: true,
      username: 'alice',
    }, storage)
    expect(loadMobileLastPage(storage)).toEqual({
      tab: 'account',
      groupId: null,
      session: null,
      subOpen: true,
      username: 'alice',
    })
  })

  it('rejects malformed or unknown tab payloads and tolerates throwing storage', () => {
    const { storage } = makeStorage({
      [MOBILE_LAST_PAGE_KEY]: JSON.stringify({ tab: 'unknown', groupId: 1, session: { serverId: 1 } }),
    })
    expect(loadMobileLastPage(storage)).toBeNull()

    storage.setItem(MOBILE_LAST_PAGE_KEY, 'not-json{')
    expect(loadMobileLastPage(storage)).toBeNull()

    storage.setItem(MOBILE_LAST_PAGE_KEY, JSON.stringify({ tab: 'bot', groupId: '', session: { serverId: 'n', sessionId: '' } }))
    expect(loadMobileLastPage(storage)).toEqual({
      tab: 'bot',
      groupId: null,
      session: null,
      subOpen: false,
      username: null,
    })

    const throwing: MobilePageStorage = {
      getItem() { throw new Error('denied') },
      setItem() { throw new Error('denied') },
      removeItem() { throw new Error('denied') },
    }
    expect(loadMobileLastPage(throwing)).toBeNull()
    expect(() => saveMobileLastPage({ tab: 'todos', groupId: null, session: null, subOpen: false, username: null }, throwing)).not.toThrow()
  })

  it('persists only valid personal center sections and only on mobile viewports', () => {
    const { storage } = makeStorage()
    for (const id of CENTER_SECTION_IDS) saveMobileCenterSection(id, storage)
    saveMobileCenterSection('bogus-section', storage)
    expect(loadMobileCenterSection(storage)).toBe(CENTER_SECTION_IDS[CENTER_SECTION_IDS.length - 1])
    storage.removeItem(MOBILE_CENTER_SECTION_KEY)
    saveMobileCenterSection('not-valid', storage)
    expect(loadMobileCenterSection(storage)).toBeNull()

    const originalWindow = globalThis.window
    const mobileWindow = { matchMedia: (q: string) => ({ matches: q !== '(min-width: 48rem)' }) } as unknown as Window & typeof globalThis
    const desktopWindow = { matchMedia: () => ({ matches: true }) } as unknown as Window & typeof globalThis
    vi.stubGlobal('window', mobileWindow)
    expect(matchesMobileLayout()).toBe(true)
    vi.stubGlobal('window', desktopWindow)
    expect(matchesMobileLayout()).toBe(false)
    if (originalWindow) vi.stubGlobal('window', originalWindow)
    else vi.unstubAllGlobals()
  })

  it('wires App.vue and PersonalCenterPage.vue to restore after connectHub and flush on hide/pagehide', async () => {
    const app = await readFile(resolve(process.cwd(), 'packages/web-ui/src/App.vue'), 'utf8')
    expect(app).toContain('loadMobileLastPage')
    expect(app).toContain('await store.connectHub()')
    expect(app).toContain('store.groupChat.activeGroupId = saved.groupId')
    expect(app).toContain('store.openSession(saved.session.serverId, saved.session.sessionId)')
    expect(app).toContain("window.addEventListener('pagehide', persistMobileLastPage)")
    expect(app).toContain("document.addEventListener('visibilitychange', onVisibilityPersist)")

    const page = await readFile(resolve(process.cwd(), 'packages/web-ui/src/components/PersonalCenterPage.vue'), 'utf8')
    expect(page).toContain('loadMobileCenterSection()')
    expect(page).toContain('saveMobileCenterSection(section)')
  })
})
