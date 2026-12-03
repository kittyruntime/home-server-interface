import type { InjectionKey, Ref } from 'vue'

// A desktop window whose app has its own top bar (Files) has no title bar:
// the app's bar carries the window controls, and its empty part moves the
// window. The window provides this; the bar takes it when it is there.
export type WindowChrome = {
  /** Where the window puts its controls (minimize, maximize, close). */
  controls: Ref<HTMLElement | null>
  startDrag: (e: PointerEvent) => void
  toggleMaximize: () => void
}

export const windowChromeKey: InjectionKey<WindowChrome> = Symbol('window-chrome')

// Anything a click acts on keeps its click: only the bar itself moves the window.
const INTERACTIVE = 'button, a, input, select, textarea, label, [role="button"], [role="tab"], [contenteditable]'

export function movesWindow(target: { closest: (sel: string) => unknown } | null): boolean {
  return !!target && !target.closest(INTERACTIVE)
}
