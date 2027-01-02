export const MOBILE_LAST_PAGE_KEY = 'mais_mobile_last_page_v1'
export const MOBILE_CENTER_SECTION_KEY = 'mais_mobile_center_section_v1'

export type MobilePageTab = 'todos' | 'bot' | 'workspace' | 'account'

export interface MobileLastPageState {
  tab: MobilePageTab
  groupId: string | null
  session: { serverId: string; sessionId: string } | null
  subOpen: boolean
  username: string | null
}

export interface MobilePageStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const MOBILE_TABS: readonly MobilePageTab[] = ['todos', 'bot', 'workspace', 'account']

export const CENTER_SECTION_IDS = [
  'appearance',
  'mais-bot',
  'speech',
  'servers',
  'add-node',
  'connection',
  'external-api',
  'security',
  'users',
] as const

function resolveStorage(storage?: MobilePageStorage): MobilePageStorage | undefined {
  if (storage) return storage
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    return undefined
  }
}

export function matchesMobileLayout(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && !window.matchMedia('(min-width: 48rem)').matches
}

export function loadMobileLastPage(storage?: MobilePageStorage): MobileLastPageState | null {
  const store = resolveStorage(storage)
  if (!store) return null
  try {
    const raw = store.getItem(MOBILE_LAST_PAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (typeof obj.tab !== 'string' || !MOBILE_TABS.includes(obj.tab as MobilePageTab)) return null
    const groupId = typeof obj.groupId === 'string' && obj.groupId.length > 0 ? obj.groupId : null
    let session: { serverId: string; sessionId: string } | null = null
    if (obj.session && typeof obj.session === 'object' && !Array.isArray(obj.session)) {
      const s = obj.session as Record<string, unknown>
      if (typeof s.serverId === 'string' && s.serverId && typeof s.sessionId === 'string' && s.sessionId) {
        session = { serverId: s.serverId, sessionId: s.sessionId }
      }
    }
    const username = typeof obj.username === 'string' && obj.username ? obj.username : null
    return {
      tab: obj.tab as MobilePageTab,
      groupId,
      session,
      subOpen: obj.subOpen === true,
      username,
    }
  } catch {
    return null
  }
}

export function saveMobileLastPage(state: MobileLastPageState, storage?: MobilePageStorage): void {
  const store = resolveStorage(storage)
  if (!store) return
  try {
    store.setItem(MOBILE_LAST_PAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore private mode / quota / stubbed storage.
  }
}

export function loadMobileCenterSection(storage?: MobilePageStorage): string | null {
  const store = resolveStorage(storage)
  if (!store) return null
  try {
    const raw = store.getItem(MOBILE_CENTER_SECTION_KEY)
    return raw && (CENTER_SECTION_IDS as readonly string[]).includes(raw) ? raw : null
  } catch {
    return null
  }
}

export function saveMobileCenterSection(section: string, storage?: MobilePageStorage): void {
  const store = resolveStorage(storage)
  if (!store) return
  if (!(CENTER_SECTION_IDS as readonly string[]).includes(section)) return
  try {
    store.setItem(MOBILE_CENTER_SECTION_KEY, section)
  } catch {
    // Ignore private mode / quota / stubbed storage.
  }
}
