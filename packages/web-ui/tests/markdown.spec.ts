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
})
