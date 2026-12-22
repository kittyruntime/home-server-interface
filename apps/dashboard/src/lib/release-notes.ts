// The subset of Markdown of our release notes: headings, bullet lists, bold,
// inline code and links. A line that follows another without a blank one
// continues it, as the changelog wraps its entries.

type Inline =
  | { t: 'text'; v: string }
  | { t: 'bold'; v: string }
  | { t: 'code'; v: string }
  | { t: 'link'; v: string; href: string }

export type Block =
  | { k: 'h';  children: Inline[] }
  | { k: 'li'; children: Inline[] }
  | { k: 'p';  children: Inline[] }

const INLINE_RE = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)/g

function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  let last = 0
  let m: RegExpExecArray | null
  INLINE_RE.lastIndex = 0
  while ((m = INLINE_RE.exec(text))) {
    if (m.index > last) out.push({ t: 'text', v: text.slice(last, m.index) })
    if (m[1] !== undefined) out.push({ t: 'bold', v: m[1] })
    else if (m[2] !== undefined) out.push({ t: 'code', v: m[2] })
    else if (m[3] !== undefined) {
      const href = m[4] ?? ''
      out.push(/^https?:\/\//i.test(href) ? { t: 'link', v: m[3], href } : { t: 'text', v: m[3] })
    }
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ t: 'text', v: text.slice(last) })
  return out
}

export function parseReleaseNotes(md: string): Block[] {
  const texts: { k: Block['k']; text: string }[] = []
  let open = false // whether the next plain line continues the last block
  for (const raw of md.split('\n')) {
    const line = raw.trim()
    if (!line) { open = false; continue }
    const h = /^#{1,6}\s+(.*)$/.exec(line)
    if (h) { texts.push({ k: 'h', text: h[1] ?? '' }); open = false; continue }
    const li = /^[-*]\s+(.*)$/.exec(line)
    if (li) { texts.push({ k: 'li', text: li[1] ?? '' }); open = true; continue }
    const last = texts.at(-1)
    if (open && last) last.text += ` ${line}`
    else { texts.push({ k: 'p', text: line }); open = true }
  }
  return texts.map(b => ({ k: b.k, children: parseInline(b.text) }))
}
