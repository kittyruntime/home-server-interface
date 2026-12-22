import { categoryOf } from './file-category'

// Which view a folder opens in. One is chosen for all of them; a folder of
// photos or films asks for its own, and what someone picks there is kept.

export const VIEWS = ['list', 'grid', 'gallery'] as const
export type FileView = typeof VIEWS[number]
export interface FolderView { path: string; view: FileView }
export const MAX_FOLDER_VIEWS = 200

interface Item { name: string; type: 'dir' | 'file' }

/** The view that suits the files: photos by date, films as pictures with names; null for anything else. */
export function suggestedView(entries: readonly Item[]): FileView | null {
  let files = 0, images = 0, videos = 0
  for (const e of entries) {
    if (e.type === 'dir' || e.name.startsWith('.')) continue
    files++
    const c = categoryOf(e.name)
    if (c === 'image') images++
    else if (c === 'video') videos++
  }
  if (images + videos < files * 0.6) return null
  if (images >= 6 && images >= videos) return 'gallery'
  return videos >= 2 && videos > images ? 'grid' : null
}

export function viewOf(path: string | null, general: FileView, kept: readonly FolderView[], suggestion: FileView | null): FileView {
  return kept.find(f => f.path === path)?.view ?? suggestion ?? general
}

/**
 * Someone picks a view. In a folder with one of its own it stays there;
 * elsewhere it becomes the view of every folder.
 */
export function chooseView(path: string, view: FileView, kept: readonly FolderView[], suggestion: FileView | null): { view?: FileView; folderViews: FolderView[] } {
  const others = kept.filter(f => f.path !== path)
  if (suggestion === null) return { view, folderViews: others }
  return { folderViews: view === suggestion ? others : [{ path, view }, ...others].slice(0, MAX_FOLDER_VIEWS) }
}

export function normalizeFolderViews(raw: unknown): FolderView[] {
  if (!Array.isArray(raw)) return []
  const out: FolderView[] = []
  for (const f of raw as Partial<FolderView>[]) {
    if (typeof f?.path === 'string' && f.path.startsWith('/') && VIEWS.includes(f.view as FileView) && !out.some(o => o.path === f.path)) out.push({ path: f.path, view: f.view as FileView })
  }
  return out.slice(0, MAX_FOLDER_VIEWS)
}
