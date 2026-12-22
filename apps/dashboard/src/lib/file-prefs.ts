import { ref } from 'vue'
import { COLUMNS, type Column, type FileSort, type SortDir, type SortField } from './file-sort'
import { normalizeFolderViews, VIEWS, type FileView, type FolderView } from './folder-view'
import { normalizeBookmarks, type Bookmark } from './bookmarks'

// File manager display preferences (#196): sort, visible columns, hidden files
// and view. Kept in localStorage for an instant read and synced with the
// account by ./preferences.ts, like the appearance.

/** The sections of the properties window, which fold away. */
export const PROP_SECTIONS = ['storage', 'general', 'dates', 'permissions', 'details'] as const
export type PropSectionId = typeof PROP_SECTIONS[number]

export const TILE_SIZES = ['s', 'm', 'l'] as const
export type TileSize = typeof TILE_SIZES[number]

export interface FilePrefs {
  sortField: SortField
  sortDir: SortDir
  columns: Column[]
  showHidden: boolean
  /** Admins: show the whole server ("/") among the places. */
  showRoot: boolean
  view: FileView
  /** Folders of photos and films open in the view that suits them. */
  autoView: boolean
  /** The view picked in one of those. */
  folderViews: FolderView[]
  tileSize: TileSize
  bookmarks: Bookmark[]
  /** Properties sections folded away. */
  foldedSections: PropSectionId[]
}

export const DEFAULT_FILE_PREFS: FilePrefs = {
  sortField: 'name',
  sortDir: 'asc',
  columns: ['size', 'modified'],
  showHidden: false,
  showRoot: true,
  view: 'list',
  autoView: true,
  folderViews: [],
  tileSize: 'm',
  bookmarks: [],
  foldedSections: ['dates', 'details'],
}

const STORAGE_KEY = 'file-prefs'
const FIELDS: readonly SortField[] = ['name', 'modified', 'size', 'type']

/** Each field falls back to its default on its own, so one bad value never resets the others. */
export function normalizeFilePrefs(raw: unknown): FilePrefs {
  const v = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const d = DEFAULT_FILE_PREFS
  const columns = Array.isArray(v.columns)
    ? COLUMNS.filter(c => (v.columns as unknown[]).includes(c))
    : d.columns
  return {
    sortField: FIELDS.includes(v.sortField as SortField) ? v.sortField as SortField : d.sortField,
    sortDir: v.sortDir === 'asc' || v.sortDir === 'desc' ? v.sortDir : d.sortDir,
    columns,
    showHidden: typeof v.showHidden === 'boolean' ? v.showHidden : d.showHidden,
    showRoot: typeof v.showRoot === 'boolean' ? v.showRoot : d.showRoot,
    view: VIEWS.includes(v.view as FileView) ? v.view as FileView : d.view,
    autoView: typeof v.autoView === 'boolean' ? v.autoView : d.autoView,
    folderViews: normalizeFolderViews(v.folderViews),
    tileSize: TILE_SIZES.includes(v.tileSize as TileSize) ? v.tileSize as TileSize : d.tileSize,
    bookmarks: v.bookmarks === undefined ? d.bookmarks : normalizeBookmarks(v.bookmarks),
    foldedSections: Array.isArray(v.foldedSections)
      ? PROP_SECTIONS.filter(s => (v.foldedSections as unknown[]).includes(s))
      : d.foldedSections,
  }
}

function read(): FilePrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return normalizeFilePrefs(raw ? JSON.parse(raw) : null)
  } catch { return { ...DEFAULT_FILE_PREFS } }
}

const filePrefs = ref<FilePrefs>(read())

export function useFilePrefs() {
  function setFilePrefs(patch: Partial<FilePrefs>) {
    filePrefs.value = normalizeFilePrefs({ ...filePrefs.value, ...patch })
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(filePrefs.value)) } catch { /* this session only */ }
  }
  function setSort(sort: FileSort) { setFilePrefs({ sortField: sort.field, sortDir: sort.dir }) }
  return { filePrefs, setFilePrefs, setSort }
}
