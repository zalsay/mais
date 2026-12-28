import { describe, expect, it } from 'vitest'
import { foldRawEventsToTimeline } from '../src/stores/hubStore.js'

const mediaCtx = { serverId: 'n1', sessionId: 's1', baseUrl: 'https://hub.example', token: 'tok' }

function foldSingle(role: 'user/message' | 'assistant/message', content: unknown[]) {
  const data = role === 'user/message'
    ? { source: { kind: 'user' }, content }
    : { message: { role: 'assistant', content } }
  const { messages } = foldRawEventsToTimeline(
    [{ event: { seq: 1, time: 100, type: role, data } }],
    true,
    mediaCtx,
  )
  return messages
}

describe('timeline image attachment extraction', () => {
  it('resolves dsh-resource and /api/file URLs in user image blocks into Hub media proxy URLs', () => {
    const messages = foldSingle('user/message', [
      { type: 'image', url: 'dsh-resource://file/session/s1/pics/a.png' },
      { type: 'image', url: '/api/file?path=%2Ftmp%2Fshot.png&token=tok' },
    ])
    const images = messages[0]?.attachments ?? []
    expect(images).toHaveLength(2)
    expect(images[0]?.kind).toBe('image')
    expect(images[0]?.previewUrl).toBe('https://hub.example/api/nodes/n1/media?sessionId=s1&path=pics%2Fa.png&token=tok')
    expect(images[1]?.previewUrl).toBe('https://hub.example/api/nodes/n1/media?sessionId=s1&path=%2Ftmp%2Fshot.png&token=tok')
  })

  it('supports source base64 image blocks in assistant messages', () => {
    const messages = foldSingle('assistant/message', [
      { type: 'text', text: '看这张图' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ])
    expect(messages[0]?.attachments?.[0]).toMatchObject({
      kind: 'image',
      mimeType: 'image/png',
      previewUrl: 'data:image/png;base64,AAAA',
    })
  })

  it('treats file blocks carrying image content or extensions as images while keeping non-image files as files', () => {
    const messages = foldSingle('user/message', [
      { type: 'file', name: 'photo.png', mediaType: 'image/png', path: '/workspace/photo.png' },
      { type: 'file', name: 'render.jpg', attachment: { mediaType: 'image/jpeg' } },
      { type: 'file', name: 'report.pdf', mediaType: 'application/pdf', size: 123 },
    ])
    const attachments = messages[0]?.attachments ?? []
    expect(attachments[0]).toMatchObject({
      kind: 'image',
      name: 'photo.png',
      filePath: '/workspace/photo.png',
      previewUrl: 'https://hub.example/api/nodes/n1/media?sessionId=s1&path=%2Fworkspace%2Fphoto.png&token=tok',
    })
    expect(attachments[1]).toMatchObject({
      kind: 'image',
      name: 'render.jpg',
      mimeType: 'image/jpeg',
    })
    expect(attachments[1]?.previewUrl).toBeUndefined()
    expect(attachments[2]).toEqual({ kind: 'file', name: 'report.pdf', size: 123 })
  })

  it('resolves file:// and relative image URLs from tool results and rejects unsafe schemes', () => {
    const entries = [
      {
        event: {
          seq: 1,
          time: 100,
          type: 'tool/call',
          data: { callId: 'c1', name: 'read_image', arguments: {} },
        },
      },
      {
        event: {
          seq: 2,
          time: 110,
          type: 'tool/result',
          data: {
            message: {
              source: { kind: 'tool', callId: 'c1' },
              content: [
                {
                  type: 'tool-result',
                  toolCallId: 'c1',
                  content: [
                    { type: 'image', url: 'file:///tmp/out.webp' },
                    { type: 'image', url: 'shots/local.jpg' },
                    { type: 'image', url: 'javascript:alert(1)' },
                  ],
                },
              ],
            },
          },
        },
      },
    ]
    const { messages } = foldRawEventsToTimeline(entries, true, mediaCtx)
    const attachments = messages[0]?.attachments ?? []
    expect(attachments[0]?.previewUrl).toBe('https://hub.example/api/nodes/n1/media?sessionId=s1&path=%2Ftmp%2Fout.webp&token=tok')
    expect(attachments[1]?.previewUrl).toBe('https://hub.example/api/nodes/n1/media?sessionId=s1&path=shots%2Flocal.jpg&token=tok')
    expect(attachments[2]?.previewUrl).toBeUndefined()
  })
})

import { renderSafeMarkdown } from '../src/utils/markdown.js'
import { resolveMentionMarkdownImageContext } from '../src/utils/botWorkspace.js'

describe('remote mention reply bubble image context', () => {
  it('renders a relative DSH markdown image in a remote Bot reply bubble through the target node media proxy', () => {
    const fallback = { kind: 'native', baseUrl: 'https://hub.example', sessionId: 'main-sess' } as const
    const ctx = resolveMentionMarkdownImageContext(
      { sessionTarget: { serverId: 'node_37141974', sessionId: 'session-e5b3345e' } },
      fallback,
      { baseUrl: 'https://hub.example', token: 'tok', cwd: '/Users/sisu/Documents/dev' },
    )
    const html = renderSafeMarkdown('### 新增「设置 → 快捷键」\n\n![快捷键设置](<anyeyes-shortcuts.png>)', { imageContext: ctx })
    expect(html).toContain('<img ')
    expect(html).toContain('alt="快捷键设置"')
    const src = /src="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&')
    expect(src).toContain('https://hub.example/api/nodes/node_37141974/media?')
    expect(src).toContain('sessionId=session-e5b3345e')
    expect(src).toContain('path=anyeyes-shortcuts.png')
    expect(src).not.toContain('/api/mais-bot/chat/media')
  })

  it('keeps native fallback context when the message has no sessionTarget', () => {
    const fallback = { kind: 'native', baseUrl: 'https://hub.example', sessionId: 'main-sess' } as const
    expect(resolveMentionMarkdownImageContext({}, fallback, { baseUrl: 'https://hub.example' })).toBe(fallback)
  })
})

import { afterEach, vi } from 'vitest'
import { buildNodeMediaUrl, buildNativeMediaUrl, resolveMarkdownImageSrc } from '../src/utils/mediaUrl.js'

describe('media URLs respect effective base URL prefix (portal /mais subpath)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('prefixes node and native media URLs with /mais when page is served under /mais/', () => {
    vi.stubGlobal('location', { pathname: '/mais/' })

    const nodeUrl = buildNodeMediaUrl({ serverId: 'node_37141974', sessionId: 's1', path: 'anyeyes-shortcuts.png' })
    expect(nodeUrl).toContain('/mais/api/nodes/node_37141974/media?')
    expect(nodeUrl.startsWith('/mais/api/nodes/')).toBe(true)
    expect(nodeUrl.startsWith('/api/')).toBe(false)

    const nativeUrl = buildNativeMediaUrl({ path: '/tmp/a.png' })
    expect(nativeUrl.startsWith('/mais/api/mais-bot/chat/media?')).toBe(true)

    const resolved = resolveMarkdownImageSrc('/api/nodes/n1/media?sessionId=s1&path=a.png', {
      kind: 'node', serverId: 'n1', sessionId: 's1',
    })
    expect(resolved?.startsWith('/mais/api/nodes/n1/media?')).toBe(true)
  })

  it('keeps root-relative media URLs when page is served at / and explicit baseUrl wins', () => {
    vi.stubGlobal('location', { pathname: '/' })
    expect(buildNodeMediaUrl({ serverId: 'n1', sessionId: 's1', path: 'a.png' }).startsWith('/api/nodes/n1/media?')).toBe(true)

    vi.stubGlobal('location', { pathname: '/mais/' })
    expect(buildNodeMediaUrl({ baseUrl: 'https://hub.example', serverId: 'n1', sessionId: 's1', path: 'a.png' }).startsWith('https://hub.example/api/nodes/n1/media?')).toBe(true)
  })
})
