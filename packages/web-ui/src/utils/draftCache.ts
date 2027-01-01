export const COMPOSER_DRAFT_CACHE_KEY = 'mais_composer_drafts_v1'
const MAX_CACHED_DRAFTS = 50

export interface DraftCacheStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function resolveStorage(storage?: DraftCacheStorage): DraftCacheStorage | undefined {
  if (storage) return storage
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    return undefined
  }
}

export function loadDraftCache(scopeKey: string, storage?: DraftCacheStorage): string {
  if (!scopeKey) return ''
  const store = resolveStorage(storage)
  if (!store) return ''
  try {
    const raw = store.getItem(COMPOSER_DRAFT_CACHE_KEY)
    if (!raw) return ''
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
    const value = (parsed as Record<string, unknown>)[scopeKey]
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

export function saveDraftCache(scopeKey: string, text: string, storage?: DraftCacheStorage): void {
  if (!scopeKey) return
  const store = resolveStorage(storage)
  if (!store) return
  try {
    const raw = store.getItem(COMPOSER_DRAFT_CACHE_KEY)
    const next: Record<string, string> = {}
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (key !== scopeKey && typeof value === 'string' && value.length > 0) next[key] = value
          }
        }
      } catch {
        // Rebuild map from scratch when cached payload is malformed.
      }
    }
    if (text.length > 0) next[scopeKey] = text
    const keys = Object.keys(next)
    if (keys.length > MAX_CACHED_DRAFTS) {
      for (const key of keys.slice(0, keys.length - MAX_CACHED_DRAFTS)) delete next[key]
    }
    if (keys.length === 0) store.removeItem(COMPOSER_DRAFT_CACHE_KEY)
    else store.setItem(COMPOSER_DRAFT_CACHE_KEY, JSON.stringify(next))
  } catch {
    // Ignore private mode / quota / stubbed localStorage without full API.
  }
}
