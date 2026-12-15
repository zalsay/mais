import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildHubApp } from '../src/app.js'
import { resolveHubConfig } from '../src/config.js'
import { decodeTypertBytes, imageMimeForPath, isAllowedImageMime, parseAttachmentQuery } from '../src/media.js'
import type { NodeRegistry } from '../src/node-registry.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('media helpers & /api/nodes/:serverId/media', () => {
  it('decodes Typert bytes from base64 wrappers, byte arrays, and JSON-serialized Uint8Array objects', () => {
    const raw = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    expect(decodeTypertBytes({ $base64: raw.toString('base64') })).toEqual(raw)
    expect(decodeTypertBytes({ '0': 137, '1': 80, '2': 78, '3': 71, '4': 13, '5': 10, '6': 26, '7': 10 })).toEqual(raw)
    expect(decodeTypertBytes([137, 80, 78, 71])).toEqual(Buffer.from([137, 80, 78, 71]))
    expect(decodeTypertBytes({ type: 'Buffer', data: [1, 2, 3] })).toEqual(Buffer.from([1, 2, 3]))
    expect(decodeTypertBytes({ '0': 1, '2': 3 })).toBeUndefined()
    expect(imageMimeForPath('/workspace/foo.png?v=1')).toBe('image/png')
    expect(imageMimeForPath('/workspace/foo.txt')).toBeUndefined()
    expect(isAllowedImageMime('image/png; charset=utf-8')).toBe('image/png')
    expect(parseAttachmentQuery({
      attachmentId: 'sha256:abc',
      mediaType: 'image/png',
      bytes: '120',
      width: '10',
      height: '10',
    })).toEqual({
      attachmentId: 'sha256:abc',
      mediaType: 'image/png',
      bytes: 120,
      width: 10,
      height: 10,
    })
  })

  it('serves session/attachment and workspaceFiles/readBytes over GET /api/nodes/:serverId/media with query-token auth', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'hub-node-media-'))
    cleanups.push(() => rm(cwd, { recursive: true, force: true }))
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
    const webpBytes = Buffer.from('RIFF....WEBP')
    const typertCalls: Array<{ endpoint: string; args?: Record<string, unknown> }> = []

    const fakeConn = {
      isDshNode: true,
      serverId: 'node-1',
      status: 'online',
      async callDshTypert(endpoint: string, args?: Record<string, unknown>) {
        typertCalls.push({ endpoint, args })
        if (endpoint === 'session/attachment') {
          return {
            ok: true,
            value: {
              attachment: (args?.request as { attachment: unknown })?.attachment,
              data: pngBytes.toString('base64'),
            },
          }
        }
        if (endpoint === 'workspaceFiles/readBytes') {
          if (args?.path === '/workspace/legacy-array.webp') {
            return {
              ok: true,
              value: { data: Object.fromEntries(Array.from(webpBytes.entries()).map(([k, v]) => [String(k), v])) },
            }
          }
          return {
            ok: true,
            value: { data: { $base64: webpBytes.toString('base64') } },
          }
        }
        return { ok: false, error: { code: 'not_found', message: 'not found' } }
      },
    }

    const fakeRegistry = {
      listNodes: () => [],
      getNodeInfo: (id: string) => (id === 'node-1' ? { serverId: 'node-1', status: 'online' } : undefined),
      getConnection: (id: string) => (id === 'node-1' ? fakeConn : undefined),
      subscribeEvents: () => () => {},
      subscribeCoordinatorEvents: () => () => {},
      closeAll: async () => {},
    } as unknown as NodeRegistry

    const config = resolveHubConfig({
      port: 0,
      webTokens: [{ id: 'test-web', token: 'secret-web-token' }],
      usersFile: join(cwd, 'users.yaml'),
    })
    const { app } = await buildHubApp(config, fakeRegistry)
    await app.listen({ host: '127.0.0.1', port: 0 })
    cleanups.push(() => app.close())
    const addr = app.server.address() as { port: number }
    const base = `http://127.0.0.1:${addr.port}`

    // Rejects unauthenticated requests
    const unauth = await fetch(`${base}/api/nodes/node-1/media?sessionId=s1&path=/workspace/a.webp`)
    expect(unauth.status).toBe(401)

    // Rejects non-image path requests
    const nonImg = await fetch(`${base}/api/nodes/node-1/media?sessionId=s1&path=/workspace/a.txt&token=secret-web-token`)
    expect(nonImg.status).toBe(400)

    // Serves durable attachment via query token auth
    const attRes = await fetch(
      `${base}/api/nodes/node-1/media?sessionId=s1&attachmentId=att-1&mediaType=image%2Fpng&bytes=12&width=10&height=10&token=secret-web-token`,
    )
    expect(attRes.status).toBe(200)
    expect(attRes.headers.get('content-type')).toBe('image/png')
    expect(attRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await attRes.arrayBuffer())).toEqual(pngBytes)

    // Serves compact $base64 workspace image
    const fileRes = await fetch(`${base}/api/nodes/node-1/media?sessionId=s1&path=/workspace/chart.webp&token=secret-web-token`)
    expect(fileRes.status).toBe(200)
    expect(fileRes.headers.get('content-type')).toBe('image/webp')
    expect(Buffer.from(await fileRes.arrayBuffer())).toEqual(webpBytes)

    // Serves legacy numeric-key Uint8Array JSON payload from un-upgraded node plugin
    const legacyRes = await fetch(`${base}/api/nodes/node-1/media?sessionId=s1&path=/workspace/legacy-array.webp&token=secret-web-token`)
    expect(legacyRes.status).toBe(200)
    expect(Buffer.from(await legacyRes.arrayBuffer())).toEqual(webpBytes)

    expect(typertCalls[0]).toEqual({
      endpoint: 'session/attachment',
      args: {
        request: {
          sessionId: 's1',
          attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 12, width: 10, height: 10 },
        },
      },
    })
  })
})
