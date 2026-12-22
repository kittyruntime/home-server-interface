// The gallery's rows: folders, then the pictures of each month, then the other
// files. Their heights are known without rendering them, so a folder of
// thousands of photos only holds the rows in view.

export interface GalleryItem { path: string; name: string; type: 'dir' | 'file'; mtime: string }
export type RowKind = 'title' | 'folders' | 'tiles' | 'files'
export interface GalleryRow<T> { kind: RowKind; key: string; top: number; height: number; items: T[]; month?: string }

export const GAP = 4
export const TITLE_HEIGHT = 44
export const LINE_HEIGHT = 44
const LINE_WIDTH = 220

export interface GalleryLayout<T> { rows: GalleryRow<T>[]; height: number; columns: number; tile: number }

/** Year and month of a date, in local time: "2019-07". */
export function monthOf(mtime: string): string {
  const d = new Date(mtime)
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function layoutGallery<T extends GalleryItem>(items: readonly T[], width: number, target: number, isMedia: (item: T) => boolean): GalleryLayout<T> {
  const columns = Math.max(2, Math.round((width + GAP) / (target + GAP)))
  const tile = Math.max(1, (width - GAP * (columns - 1)) / columns)
  const lines = Math.max(1, Math.floor((width + GAP) / (LINE_WIDTH + GAP)))
  const rows: GalleryRow<T>[] = []
  let top = 0
  const push = (kind: RowKind, key: string, height: number, of: T[], month?: string) => {
    rows.push({ kind, key, top, height, items: of, ...(month !== undefined && { month }) })
    top += height
  }
  const inRows = (kind: RowKind, key: string, of: T[], per: number, height: number) => {
    for (let i = 0; i < of.length; i += per) push(kind, `${key}:${i}`, height, of.slice(i, i + per))
  }
  inRows('folders', 'folders', items.filter(i => i.type === 'dir'), lines, LINE_HEIGHT + GAP)
  let month: string | null = null
  let run: T[] = []
  let n = 0
  const flush = () => { if (run.length) inRows('tiles', `m${n}`, run, columns, tile + GAP); run = [] }
  for (const item of items) {
    if (item.type === 'dir' || !isMedia(item)) continue
    const of = monthOf(item.mtime)
    if (of !== month) {
      flush()
      month = of
      push('title', `t${++n}`, TITLE_HEIGHT, [], of)
    }
    run.push(item)
  }
  flush()
  const files = items.filter(i => i.type === 'file' && !isMedia(i))
  if (files.length) {
    push('title', 'files', TITLE_HEIGHT, [])
    inRows('files', 'files', files, lines, LINE_HEIGHT + GAP)
  }
  return { rows, height: top, columns, tile }
}

/** The rows between two heights, and a margin on each side. */
export function rowsBetween<T>(rows: readonly GalleryRow<T>[], from: number, to: number, margin = 600): GalleryRow<T>[] {
  return rows.filter(r => r.top + r.height > from - margin && r.top < to + margin)
}

/** The item an arrow key leads to: beside it, or in the same place of the row above or below. */
export function stepGallery<T extends { path: string }>(rows: readonly GalleryRow<T>[], path: string | null, key: string): T | null {
  const full = rows.filter(r => r.items.length)
  if (!full.length) return null
  if (key === 'Home') return full[0]!.items[0]!
  if (key === 'End') return full.at(-1)!.items.at(-1)!
  const y = full.findIndex(r => r.items.some(i => i.path === path))
  if (y < 0) return full[0]!.items[0]!
  const x = full[y]!.items.findIndex(i => i.path === path)
  if (key === 'ArrowRight') return full[y]!.items[x + 1] ?? full[y + 1]?.items[0] ?? null
  if (key === 'ArrowLeft') return full[y]!.items[x - 1] ?? full[y - 1]?.items.at(-1) ?? null
  const row = key === 'ArrowDown' ? full[y + 1] : key === 'ArrowUp' ? full[y - 1] : undefined
  return row ? row.items[Math.min(x, row.items.length - 1)]! : null
}
