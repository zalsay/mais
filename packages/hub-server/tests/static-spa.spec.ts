import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildHubApp } from '../src/app.js'
import { resolveHubConfig } from '../src/config.js'
import type { NodeRegistry } from '../src/node-registry.js'

const tempDirs: string[] = []
const apps: FastifyInstance[] = []

afterEach(async () => {
  while (apps.length) {
    const app = apps.pop()!
    app.server.closeAllConnections()
    await app.close()
  }
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('SPA static serving after rebuild without restart', () => {
  it('reads index.html from disk per navigation and never serves HTML fallback for missing assets', async () => {
    const dir = mkdtempSync('/tmp/hub-static-spa-')
    tempDirs.push(dir)
    const webDistDir = join(dir, 'web')
    mkdirSync(join(webDistDir, 'assets'), { recursive: true })
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><script src="./assets/index-v1.js"></script>')
    writeFileSync(join(webDistDir, 'assets', 'index-v1.js'), 'console.log(1)')
    writeFileSync(join(webDistDir, 'manifest.webmanifest'), '{"name":"Mais"}')

    const fakeRegistry = { listNodes: () => [], getConnection: () => undefined, closeAll: async () => {} } as unknown as NodeRegistry
    const config = resolveHubConfig({ port: 0, webDistDir, usersFile: join(dir, 'users.yaml') })
    const { app } = await buildHubApp(config, fakeRegistry)
    apps.push(app)
    await app.listen({ host: '127.0.0.1', port: 0 })
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`

    const first = await fetch(`${base}/`)
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toContain('no-cache')
    expect(await first.text()).toContain('index-v1.js')

    // Simulate vite build replacing hashed assets and index.html without restarting hub
    writeFileSync(join(webDistDir, 'index.html'), '<!doctype html><script src="./assets/index-v2.js"></script>')
    writeFileSync(join(webDistDir, 'assets', 'index-v2.js'), 'console.log(2)')
    unlinkSync(join(webDistDir, 'assets', 'index-v1.js'))

    const refreshed = await fetch(`${base}/`)
    expect(await refreshed.text()).toContain('index-v2.js')

    const staleJs = await fetch(`${base}/assets/index-v1.js`)
    expect(staleJs.status).toBe(404)
    expect(staleJs.headers.get('content-type')).not.toContain('text/html')

    const missingCss = await fetch(`${base}/assets/missing.css`)
    expect(missingCss.status).toBe(404)

    const missingManifest = await fetch(`${base}/missing.webmanifest`)
    expect(missingManifest.status).toBe(404)

    const freshJs = await fetch(`${base}/assets/index-v2.js`)
    expect(freshJs.status).toBe(200)
    expect(freshJs.headers.get('content-type')).toContain('application/javascript')

    const manifest = await fetch(`${base}/manifest.webmanifest`)
    expect(manifest.status).toBe(200)
    expect(manifest.headers.get('content-type')).toContain('application/manifest+json')

    const route = await fetch(`${base}/workspace/bots`)
    expect(route.status).toBe(200)
    expect(route.headers.get('content-type')).toContain('text/html')
  })
})
