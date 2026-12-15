import { Marked, Renderer, type Tokens } from 'marked'
import { resolveMarkdownImageSrc, type MarkdownImageContext } from './mediaUrl.js'

const SAFE_URL_RE = /^(?:https?:|mailto:|\/(?!\/)|#)/i
let activeImageContext: MarkdownImageContext | undefined

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function isSafeUrl(rawHref: string | null | undefined): string | undefined {
  if (!rawHref) return undefined
  const trimmed = rawHref.trim()
  if (!trimmed) return undefined
  return SAFE_URL_RE.test(trimmed) ? trimmed : undefined
}

const baseRenderer = new Renderer()
const renderer = new Renderer()

renderer.html = function ({ text }: Tokens.HTML | Tokens.Tag): string {
  return escapeHtml(text)
}

renderer.codespan = function ({ text }: Tokens.Codespan): string {
  return `<code>${escapeHtml(text)}</code>`
}

renderer.code = function ({ text, lang }: Tokens.Code): string {
  const info = lang?.trim().split(/\s+/)[0] ?? ''
  const label = info || 'code'
  return [
    '<div class="md-code-block">',
    '<div class="md-code-banner">',
    `<span class="md-code-lang">${escapeHtml(label)}</span>`,
    '<button type="button" class="md-code-copy" data-md-copy>复制</button>',
    '</div>',
    `<pre><code>${escapeHtml(text)}</code></pre>`,
    '</div>',
  ].join('')
}

renderer.link = function ({ href, title, tokens }: Tokens.Link): string {
  const inner = this.parser.parseInline(tokens)
  const safeHref = isSafeUrl(href)
  if (!safeHref) return inner
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
  return `<a href="${escapeHtml(safeHref)}"${titleAttr} target="_blank" rel="noopener noreferrer">${inner}</a>`
}

renderer.image = function ({ href, text, title }: Tokens.Image): string {
  const safeHref = resolveMarkdownImageSrc(href, activeImageContext)
  if (!safeHref) return escapeHtml(text || '')
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
  return `<img class="dsh-md-img" src="${escapeHtml(safeHref)}" alt="${escapeHtml(text || '')}"${titleAttr} loading="lazy" data-md-img>`
}

renderer.table = function (token: Tokens.Table): string {
  return `<div class="md-table-scroll">${baseRenderer.table.call(this, token)}</div>`
}

const marked = new Marked({
  breaks: true,
  gfm: true,
  renderer,
})

/** Render markdown safely by escaping raw HTML and sanitizing links while keeping code blocks verbatim. */
export function renderSafeMarkdown(
  source: string,
  options?: { readonly imageContext?: MarkdownImageContext },
): string {
  if (!source) return ''
  activeImageContext = options?.imageContext
  try {
    return marked.parse(source, { async: false }) as string
  } finally {
    activeImageContext = undefined
  }
}

/** Handle copy-button and image clicks inside rendered markdown containers. */
export function handleMarkdownClick(
  event: MouseEvent,
  onImageClick?: (src: string, alt: string) => void,
): void {
  const target = event.target
  if (!(target instanceof Element)) return
  if (onImageClick) {
    const img = target.closest('img[data-md-img]')
    if (img instanceof HTMLImageElement && img.src) {
      onImageClick(img.src, img.alt || '图片')
      return
    }
  }
  const button = target.closest('[data-md-copy]')
  if (!(button instanceof HTMLButtonElement)) return
  const block = button.closest('.md-code-block')
  const codeText = block?.querySelector('pre > code')?.textContent
  if (codeText === undefined || codeText === null) return
  void navigator.clipboard?.writeText(codeText).then(() => {
    button.textContent = '已复制'
    window.setTimeout(() => {
      if (button.isConnected) button.textContent = '复制'
    }, 1500)
  }).catch(() => undefined)
}
