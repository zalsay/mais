import { describe, expect, it } from 'vitest'
import { renderSafeMarkdown } from '../src/utils/markdown.js'

describe('renderSafeMarkdown', () => {
  it('renders quotes inside fenced code blocks and inline code without double-escaping &quot;', () => {
    const md = [
      'Inline: `{"bots": ["a"]}`',
      '',
      '```json',
      '{ "bots": [ { "shareId": "1" } ] }',
      '```',
    ].join('\n')
    const html = renderSafeMarkdown(md)
    expect(html).not.toContain('&amp;quot;')
    expect(html).toContain('md-code-block')
    expect(html).toContain('md-code-banner')
    expect(html).toContain('md-code-lang">json</span>')
    expect(html).toContain('{ &quot;bots&quot;: [ { &quot;shareId&quot;: &quot;1&quot; } ] }')
    expect(html).toContain('<code>{&quot;bots&quot;: [&quot;a&quot;]}</code>')
  })

  it('escapes raw HTML tags and strips unsafe javascript URLs', () => {
    const html = renderSafeMarkdown('hello <script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com)')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('href="https://example.com"')
  })

  it('wraps GFM tables in .md-table-scroll', () => {
    const html = renderSafeMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |')
    expect(html).toContain('<div class="md-table-scroll"><table>')
  })

  it('resolves DSH local, dsh-resource, api/file, file://, and raster data images while blocking svg data and non-image paths', () => {
    const nodeCtx = {
      kind: 'node' as const,
      baseUrl: 'https://hub.example.test',
      token: 'tok-1',
      serverId: 'srv-1',
      sessionId: 'sess-1',
    }
    const nativeCtx = {
      kind: 'native' as const,
    }
    const md = [
      '![remote](https://cdn.example.test/a.png)',
      '![data-png](data:image/png;base64,iVBORw0KGgo=)',
      '![bad-svg](data:image/svg+xml;base64,PHN2Zz4=)',
      '![abs](/workspace/out.png)',
      '![rel](./charts/fig1.webp)',
      '![file](file:///workspace/pic%202.jpg)',
      '![dsh-sess](dsh-resource://file/session/sess-1/sub/diagram.png)',
      '![api-file](api/file?path=%2Fworkspace%2Fshot.png)',
      '![non-img](/workspace/secret.txt)',
    ].join('\n\n')

    const nodeHtml = renderSafeMarkdown(md, { imageContext: nodeCtx })
    expect(nodeHtml).toContain('src="https://cdn.example.test/a.png"')
    expect(nodeHtml).toContain('src="data:image/png;base64,iVBORw0KGgo="')
    expect(nodeHtml).not.toContain('data:image/svg+xml')
    expect(nodeHtml).toContain('src="https://hub.example.test/api/nodes/srv-1/media?sessionId=sess-1&amp;path=%2Fworkspace%2Fout.png&amp;token=tok-1"')
    expect(nodeHtml).toContain('src="https://hub.example.test/api/nodes/srv-1/media?sessionId=sess-1&amp;path=.%2Fcharts%2Ffig1.webp&amp;token=tok-1"')
    expect(nodeHtml).toContain('path=%2Fworkspace%2Fpic+2.jpg')
    expect(nodeHtml).toContain('path=sub%2Fdiagram.png')
    expect(nodeHtml).toContain('path=%2Fworkspace%2Fshot.png')
    expect(nodeHtml).not.toContain('secret.txt')
    expect(nodeHtml).toContain('non-img')

    const nativeHtml = renderSafeMarkdown('![native-abs](/workspace/report.png) ![native-rel](out/p.png)', { imageContext: nativeCtx })
    expect(nativeHtml).toContain('src="/api/mais-bot/chat/media?path=%2Fworkspace%2Freport.png"')
    expect(nativeHtml).toContain('src="/api/mais-bot/chat/media?path=out%2Fp.png"')
  })
})
