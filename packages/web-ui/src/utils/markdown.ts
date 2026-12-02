import { Marked } from 'marked'

const marked = new Marked({
  breaks: true,
  gfm: true,
})

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Render markdown safely by escaping raw HTML tags before parsing. */
export function renderSafeMarkdown(source: string): string {
  if (!source) return ''
  const escaped = escapeHtml(source)
  return marked.parse(escaped, { async: false }) as string
}
