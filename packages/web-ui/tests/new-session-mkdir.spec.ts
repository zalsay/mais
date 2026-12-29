import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const readSource = (rel: string) => readFile(resolve(process.cwd(), rel), 'utf8')

describe('NewSessionModal 新建目录', () => {
  it('places a 新建目录 button next to 浏览 and hides both on pure ACP nodes', async () => {
    const src = await readSource('packages/web-ui/src/components/NewSessionModal.vue')
    const cwdInput = src.indexOf('v-model="cwd"')
    const browseIdx = src.indexOf('浏览</button>'.replace('</button>', '')) // label
    const browseEnd = src.indexOf('</button>', src.indexOf('浏览', cwdInput))
    const toggleIdx = src.indexOf('data-mkdir-toggle')
    expect(cwdInput).toBeGreaterThan(-1)
    expect(browseIdx).toBeGreaterThan(cwdInput)
    expect(toggleIdx).toBeGreaterThan(browseEnd)
    expect(toggleIdx - browseEnd).toBeLessThan(900)
    const toggleStart = src.lastIndexOf('<button', toggleIdx)
    const toggleEnd = src.indexOf('</button>', toggleIdx)
    const toggleBlock = src.slice(toggleStart, toggleEnd)
    expect(toggleBlock).toContain('v-if="dirSupported"')
    expect(toggleBlock).toContain('aria-label="新建目录"')
    expect(toggleBlock).toContain('@click="toggleMkdirForm"')
  })

  it('shows inline mkdir form with single-segment validation, RPC call and cd into created path', async () => {
    const src = await readSource('packages/web-ui/src/components/NewSessionModal.vue')
    expect(src).toContain('v-if="dirSupported && mkdirOpen"')
    expect(src).toContain('data-mkdir-form')
    expect(src).toContain('v-model="mkdirName"')
    expect(src).toContain('aria-label="新目录名称"')
    expect(src).toContain('父目录：{{ cwd || listing?.path }}')
    expect(src).toContain('@keydown.enter.prevent="submitCreateDirectory"')
    expect(src).toContain('@keydown.esc.prevent="cancelMkdirForm"')
    expect(src).toContain('role="alert"')
    expect(src).toContain("if (!name || name === '.' || name === '..' || /[/\\\\]/.test(name))")
    expect(src).toContain('const res = await store.createRemoteDirectory(selectedServerId.value, parent, name)')
    expect(src).toContain('await loadDirectory(createdPath)')

    // Navigation, server switch, modal reopen reset the inline form; creating flow does not self-cancel.
    expect(src).toContain('if (!mkdirBusy.value) cancelMkdirForm()')
    expect(src).toMatch(/async function onServerChange\(\): Promise<void> \{\s*if \(!selectedServerId\.value\) return\s*cancelMkdirForm\(\)/)
    expect(src).toMatch(/watch\(\(\) => props\.open, \(isOpen\) => \{\s*if \(!isOpen\) return\s*errorMsg\.value = ''\s*cancelMkdirForm\(\)/)
  })
})

describe('hubStore.createRemoteDirectory', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('calls host.createDirectory RPC on the selected node and returns its value', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const fetchMock = vi.fn(async () => Response.json({ result: { ok: true, value: { path: '/srv/proj-a' } } }))
    vi.stubGlobal('fetch', fetchMock)
    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      const res = await store.createRemoteDirectory('node-1', '/srv', 'proj-a')
      expect(res).toEqual({ path: '/srv/proj-a' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('/api/nodes/node-1/rpc')
      expect(init.method).toBe('POST')
      expect(JSON.parse(String(init.body))).toEqual({
        method: 'host.createDirectory',
        payload: { path: '/srv', name: 'proj-a' },
      })
    } finally {
      disposePinia(pinia)
    }
  })

  it('rejects with the remote error message when mkdir fails (e.g. EEXIST)', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const fetchMock = vi.fn(async () => Response.json({
      result: { ok: false, error: { code: 'mkdir_failed', message: 'EEXIST: file already exists' } },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const pinia = createPinia()
    try {
      const store = useHubStore(pinia)
      await expect(store.createRemoteDirectory('node-1', '/srv', 'proj-a')).rejects.toThrow('EEXIST: file already exists')
    } finally {
      disposePinia(pinia)
    }
  })
})
