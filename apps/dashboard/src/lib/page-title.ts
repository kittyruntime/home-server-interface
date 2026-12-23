import { onActivated, onDeactivated, onUnmounted, reactive, ref, watchEffect } from 'vue'

// The browser tab says what is open: the app, then its section. The icon beside it
// already says it is HSI.

/** What each open app shows now, by app id: its section, its folder. */
const details = reactive(new Map<string, string>())
export const pageDetail = (app: string): string | undefined => details.get(app)

export function titleOf(...parts: (string | null | undefined)[]): string {
  const said = parts.filter((p, i): p is string => !!p && parts.indexOf(p) === i)
  return said.join(' \u00b7 ') || 'HSI'
}

/** Names the tab after the page that calls it, as long as it is there. */
export function usePageTitle(parts: () => (string | null | undefined)[]) {
  watchEffect(() => { document.title = titleOf(...parts()) })
}

/** An app's part of the title, beside its name. */
export function usePageDetail(app: string, detail: () => string | null | undefined) {
  const shown = ref(true)
  onActivated(() => { shown.value = true })
  onDeactivated(() => { shown.value = false })
  watchEffect(() => {
    const text = shown.value ? detail() : null
    if (text) details.set(app, text)
    else details.delete(app)
  })
  onUnmounted(() => { details.delete(app) })
}
