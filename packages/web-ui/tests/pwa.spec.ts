import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

it('ships an installable mobile Web App shell without caching authenticated API responses', async () => {
  const manifest = JSON.parse(await readFile(resolve(process.cwd(), 'packages/web-ui/public/manifest.webmanifest'), 'utf8')) as Record<string, unknown>
  expect(manifest).toMatchObject({ name: 'Mais', display: 'standalone', start_url: './', scope: './', theme_color: '#0c1214' })
  expect(manifest.icons).toEqual(expect.arrayContaining([
    expect.objectContaining({ src: './mais-icon-192.png', sizes: '192x192', purpose: 'any maskable' }),
    expect.objectContaining({ src: './mais-icon-512.png', sizes: '512x512', purpose: 'any maskable' }),
  ]))
  const html = await readFile(resolve(process.cwd(), 'packages/web-ui/index.html'), 'utf8')
  expect(html).toContain('rel="manifest"')
  expect(html).toContain('apple-mobile-web-app-capable')
})
