import { ref, reactive } from 'vue'
import { randomId } from './uuid'
import { coarsePointer } from './device'

export type AppId = 'files' | 'apps' | 'settings' | 'storage' | 'monitor' | 'vms' | 'sharing' | 'assistant' | 'file-preview' | 'activity'
export type SettingsSection = 'profile' | 'users' | 'places' | 'permissions' | 'groups' | 'updates' | 'alerting' | 'notifications' | 'secure'

export interface FilePreviewPayload {
  path: string
  name: string
  size: number | null
}

export interface DesktopWindow {
  id: string
  appId: AppId
  x: number
  y: number
  w: number
  h: number
  minimized: boolean
  maximized: boolean
  prevRect?: { x: number; y: number; w: number; h: number }
  zIndex: number
  focusSection?: SettingsSection
  focusNonce?: number
  filePreview?: FilePreviewPayload
  dirty?: boolean
}

// English names; i18n/labels.ts puts them in the interface language.
export const APP_LABEL = reactive<Record<AppId, string>>({
  'files': 'Files', 'apps': 'Apps', 'settings': 'Settings', 'storage': 'Storage',
  'monitor': 'Monitor', 'vms': 'VMs', 'sharing': 'Sharing', 'assistant': 'Assistant', 'file-preview': 'Preview', 'activity': 'Activity',
})

const STORAGE_KEY = 'desktop'
const MODE_KEY = 'desktopMode'
const MULTI_INSTANCE = new Set<AppId>(['files', 'file-preview'])
const MIN_W = 320
const MIN_H = 240
const MIN_VISIBLE = 80

const DEFAULT_SIZE: Record<AppId, { w: number; h: number }> = {
  'files': { w: 860, h: 560 },
  'apps': { w: 960, h: 620 },
  'settings': { w: 860, h: 560 },
  'storage': { w: 900, h: 580 },
  'monitor': { w: 860, h: 580 },
  'vms': { w: 900, h: 600 },
  'sharing': { w: 860, h: 560 },
  'assistant': { w: 820, h: 600 },
  'file-preview': { w: 760, h: 560 },
  'activity': { w: 720, h: 560 },
}

function loadWindows(): DesktopWindow[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return (parsed as DesktopWindow[])
          .filter(w => (w.appId as string) !== 'dashboard')
          // The App Store became a view of Apps: its window opens as Apps,
          // unless an Apps window is already open.
          .map(w => (w.appId as string) === 'store' ? { ...w, appId: 'apps' as AppId } : w)
          .filter((w, i, all) => w.appId !== 'apps' || all.findIndex(o => o.appId === 'apps') === i)
          .map(w => ({ ...w, dirty: false }))
      }
    }
  } catch { /* ignore */ }
  return []
}

function saveWindows(ws: DesktopWindow[]) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(ws))
}

function loadDesktopMode(): boolean {
  return localStorage.getItem(MODE_KEY) === '1'
}

function saveDesktopMode(v: boolean) {
  localStorage.setItem(MODE_KEY, v ? '1' : '0')
}

const windows = ref<DesktopWindow[]>(loadWindows())
const desktopMode = ref<boolean>(loadDesktopMode())

function persist() {
  saveWindows(windows.value)
}

function nextZIndex(): number {
  return windows.value.reduce((max, w) => Math.max(max, w.zIndex), 0) + 1
}

function cascadeOffset(): { x: number; y: number } {
  const step = (windows.value.length * 24) % 240
  return { x: 48 + step, y: 48 + step }
}

// The desktop's size, once known: a window opens within it.
let desk: { w: number; h: number } | null = null

/** A new window, in front. Under a finger it opens full: moving and sizing
 *  windows stays possible, but is not the way to start. */
function addWindow(win: Pick<DesktopWindow, 'appId' | 'focusSection' | 'filePreview'>) {
  const rect = { ...cascadeOffset(), ...DEFAULT_SIZE[win.appId] }
  const added: DesktopWindow = { id: randomId(), ...win, ...rect, minimized: false, maximized: coarsePointer, zIndex: nextZIndex() }
  if (coarsePointer) added.prevRect = rect
  if (desk) clampWindow(added, desk)
  windows.value.push(added)
  persist()
}

function clampWindow(w: DesktopWindow, bounds: { w: number; h: number }) {
  if (w.maximized) {
    w.x = 0
    w.y = 0
    w.w = bounds.w
    w.h = bounds.h
    return
  }
  w.w = Math.min(w.w, Math.max(bounds.w, MIN_W))
  w.h = Math.min(w.h, Math.max(bounds.h, MIN_H))
  w.x = Math.min(Math.max(w.x, -(w.w - MIN_VISIBLE)), Math.max(0, bounds.w - MIN_VISIBLE))
  w.y = Math.min(Math.max(w.y, 0), Math.max(0, bounds.h - MIN_VISIBLE))
}

export function useDesktop() {
  function openApp(appId: AppId, focusSection?: SettingsSection) {
    if (!MULTI_INSTANCE.has(appId)) {
      const existing = windows.value.find(w => w.appId === appId)
      if (existing) {
        if (focusSection !== undefined) {
          existing.focusSection = focusSection
          existing.focusNonce = (existing.focusNonce ?? 0) + 1
        }
        focusWindow(existing.id)
        return
      }
    }
    addWindow({ appId, focusSection })
  }

  function closeWindow(id: string) {
    windows.value = windows.value.filter(w => w.id !== id)
    persist()
  }

  function setDirty(id: string, dirty: boolean) {
    const w = windows.value.find(w => w.id === id)
    if (!w) return
    w.dirty = dirty
  }

  function openFilePreview(entry: FilePreviewPayload) {
    const existing = windows.value.find(w => w.appId === 'file-preview' && w.filePreview?.path === entry.path)
    if (existing) {
      focusWindow(existing.id)
      return
    }
    addWindow({ appId: 'file-preview', filePreview: entry })
  }

  function focusWindow(id: string) {
    const w = windows.value.find(w => w.id === id)
    if (!w) return
    w.minimized = false
    w.zIndex = nextZIndex()
    persist()
  }

  function toggleMinimize(id: string) {
    const w = windows.value.find(w => w.id === id)
    if (!w) return
    w.minimized = !w.minimized
    persist()
  }

  function toggleMaximize(id: string, bounds: { w: number; h: number }) {
    const w = windows.value.find(w => w.id === id)
    if (!w) return
    if (w.maximized) {
      if (w.prevRect) {
        w.x = w.prevRect.x
        w.y = w.prevRect.y
        w.w = w.prevRect.w
        w.h = w.prevRect.h
      }
      w.maximized = false
      w.prevRect = undefined
      clampWindow(w, bounds)
    } else {
      w.prevRect = { x: w.x, y: w.y, w: w.w, h: w.h }
      w.x = 0
      w.y = 0
      w.w = bounds.w
      w.h = bounds.h
      w.maximized = true
    }
    persist()
  }

  function moveWindow(id: string, x: number, y: number) {
    const w = windows.value.find(w => w.id === id)
    if (!w) return
    w.x = x
    w.y = y
    persist()
  }

  function resizeWindow(id: string, w: number, h: number) {
    const win = windows.value.find(win => win.id === id)
    if (!win) return
    win.w = Math.max(MIN_W, w)
    win.h = Math.max(MIN_H, h)
    persist()
  }

  function clampToViewport(bounds: { w: number; h: number }) {
    desk = bounds
    for (const w of windows.value) clampWindow(w, bounds)
    persist()
  }

  function setDesktopMode(v: boolean) {
    desktopMode.value = v
    saveDesktopMode(v)
  }

  return {
    windows,
    desktopMode,
    setDesktopMode,
    openApp,
    openFilePreview,
    closeWindow,
    focusWindow,
    toggleMinimize,
    toggleMaximize,
    moveWindow,
    resizeWindow,
    clampToViewport,
    setDirty,
  }
}
