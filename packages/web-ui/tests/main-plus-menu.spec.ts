import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useHubStore } from '../src/stores/hubStore.js'

const readSource = (rel: string) => readFile(resolve(process.cwd(), rel), 'utf8')

afterEach(() => vi.unstubAllGlobals())

describe('Main Bot two-level plus menu and attachments', () => {
  it('renders @Bot, quick starts, upload image and upload file with a second-level menu', async () => {
    const src = await readSource('packages/web-ui/src/components/BotWorkspaceView.vue')
    const plusBlock = src.slice(src.indexOf('data-bot-plus-menu'), src.indexOf('<input ref="imageInputEl"'))

    expect(plusBlock).toContain('plusSubMenu = plusSubMenu === \'bots\' ? null : \'bots\'')
    expect(plusBlock).toContain('<span class="dsb-cmenu-title">Bot 机器人</span>')
    expect(plusBlock).toContain('<span class="dsb-cmenu-title">上传图片</span>')
    expect(plusBlock).toContain('<span class="dsb-cmenu-title">上传文件</span>')
    expect(plusBlock).toContain('class="dsb-cmenu dsb-cmenu-flyout"')
    expect(plusBlock).toContain('v-for="bot in joinedBots"')
    expect(plusBlock).toContain('plusSubMenu === \'bots\' ? null')

    expect(src).toContain('aria-label="返回上一级"')
    expect(src).not.toContain("const outgoingAttachments = selectedBotKey.value === 'main' ? [] : clearAttachments()")
    expect(src).toContain('store.sendNativeMainMessage(text, effectiveMode, outgoingAttachments)')
    expect(src).toContain('const outgoingAttachments = clearAttachments()')

    // Mobile plus menu never focuses the textarea or summons the IME.
    expect(src).toContain('@touchstart.prevent="openMobilePlusMenu"')
    expect(src).toContain('@click="openMobilePlusMenu"')
    expect(src).toContain('@click.self="closeMobilePlusMenu"')
    expect(src).toContain('@click="closeMobilePlusMenu"')
    const openFn = src.slice(src.indexOf('function openMobilePlusMenu'), src.indexOf('function closeMobilePlusMenu'))
    const closeFn = src.slice(src.indexOf('function closeMobilePlusMenu'), src.indexOf('function insertCoordinatorMention'))
    expect(openFn).toContain('blurMobileComposer()')
    expect(openFn).not.toContain('focus(')
    expect(closeFn).toContain('blurMobileComposer()')
    expect(closeFn).not.toContain('focus(')
    expect(src).toMatch(/function insertCoordinatorMention[\s\S]*?if \(isMobileViewport\.value\) blurMobileComposer\(\)/)
    expect(src).toMatch(/function insertQuickStartPrompt[\s\S]*?if \(isMobileViewport\.value\) blurMobileComposer\(\)/)
    expect(src).toMatch(/function handleOutsidePointerDown[\s\S]*?target\.closest\('\.mobile-bottom-sheet'\)/)
  })

  it('sends main Bot attachments to native prompt and renders optimistic attachment bubbles', async () => {
    vi.stubGlobal('location', new URL('https://mais.test/'))
    vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
    const pinia = createPinia()
    try {
      const initialHistory = { messages: [], running: false, hasMore: false }
      const promptBodies: Array<Record<string, unknown>> = []
      const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
        switch (new URL(url, 'https://mais.test').pathname) {
          case '/api/mais-bot/native-web': return Response.json({ url: '/mais-dsh/opaque-owner_1234/' })
          case '/api/mais-bot/chat': return Response.json(initialHistory)
          case '/api/mais-bot/chat/events': {
            const opened = new ReadableStream<Uint8Array>({
              start(controller) {
                init?.signal?.addEventListener('abort', () => {
                  try { controller.close() } catch { /* already closed */ }
                }, { once: true })
              },
            })
            return new Response(opened, { headers: { 'content-type': 'application/x-ndjson' } })
          }
          case '/api/mais-bot/chat/prompt':
            promptBodies.push(JSON.parse(String(init?.body ?? '{}')))
            return Response.json({ accepted: true }, { status: 202 })
          default: throw new Error(`Unexpected request: ${url}`)
        }
      })
      vi.stubGlobal('fetch', fetchMock)
      const store = useHubStore(pinia)
      store.currentUser = { username: 'alice', displayName: 'alice', role: 'user', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' }
      await store.refreshMaisNativeWeb()
      await vi.waitFor(() => expect(store.nativeChat.canSubmit).toBe(true))

      const pngB64 = 'iVBORw0KGgoK'
      const imgAtt = { kind: 'image' as const, name: 'a.png', mimeType: 'image/png', size: 10, dataBase64: pngB64 }
      const fileAtt = { kind: 'file' as const, name: 'doc.txt', mimeType: 'text/plain', size: 12, dataBase64: 'aGVsbG8gd29ybGQ=' }

      await store.sendNativeMainMessage('看图和文件', 'steer', [imgAtt, fileAtt])
      expect(promptBodies).toHaveLength(1)
      expect(promptBodies[0]).toMatchObject({ text: '看图和文件', mode: 'steer', attachments: [imgAtt, fileAtt] })
      expect('id' in (promptBodies[0]!.attachments as Record<string, unknown>[])[0]!).toBe(false)
      const bubble1 = store.mainChatMessages.find(m => m.text === '看图和文件')
      expect(bubble1?.attachments).toEqual([
        { kind: 'image', name: 'a.png', mimeType: 'image/png', size: 10, previewUrl: `data:image/png;base64,${pngB64}` },
        { kind: 'file', name: 'doc.txt', mimeType: 'text/plain', size: 12 },
      ])

      await store.sendNativeMainMessage('', 'queue', [imgAtt])
      expect(promptBodies[1]).not.toHaveProperty('text')
      expect(promptBodies[1]).toMatchObject({ mode: 'queue', attachments: [imgAtt] })
      const bubble2 = store.mainChatMessages.find(m => m.id.includes('pending-msg:') && m.attachments?.length === 1)
      expect(bubble2?.attachments?.[0]?.name).toBe('a.png')
    } finally {
      disposePinia(pinia)
    }
  })
})
