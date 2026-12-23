import type { trpc } from './trpc'
import { gradientCss } from './wallpaper-gradients'

// The sign-in page's look (Settings > Sign-in page). Kept in the browser too,
// so the page opens at once as it was last seen, then follows the server.

export type LoginPage = Awaited<ReturnType<typeof trpc.loginPage.get.query>>
export type LoginBackground = LoginPage['background']

export const DEFAULT_LOGIN_PAGE: LoginPage = { title: '', message: '', layout: 'center', background: { kind: 'auto' }, clock: true }

const KEY = 'loginPage'

export function rememberedLoginPage(): LoginPage {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<LoginPage> | null
    if (raw && typeof raw.background?.kind === 'string') return { ...DEFAULT_LOGIN_PAGE, ...raw }
  } catch { /* unreadable: its own look */ }
  return DEFAULT_LOGIN_PAGE
}

export function rememberLoginPage(page: LoginPage) {
  try { localStorage.setItem(KEY, JSON.stringify(page)) } catch { /* private browsing */ }
}

/** Where the server keeps its image, if the page has one. */
export function loginImageUrl(bg: LoginBackground): string | null {
  if (bg.kind !== 'image') return null
  const base = import.meta.env?.VITE_API_URL ? import.meta.env.VITE_API_URL.replace(/\/trpc$/, '') : ''
  return `${base}/files/login-image?v=${encodeURIComponent(bg.version)}`
}

/** Gradients light enough for dark text; the others take white. */
const LIGHT_GRADIENTS = ['dawn', 'mist', 'dune']

/** Relative luminance of #rrggbb, 0 to 1. */
export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** What reads on a background: the theme's own text, white or near black. */
export function loginTone(bg: LoginBackground): 'theme' | 'light' | 'dark' {
  if (bg.kind === 'image') return 'light'
  // 0.179: where white and black contrast equally.
  if (bg.kind === 'color') return luminance(bg.value) > 0.179 ? 'dark' : 'light'
  if (bg.kind === 'gradient' && gradientCss(bg.id)) return LIGHT_GRADIENTS.includes(bg.id) ? 'dark' : 'light'
  return 'theme'
}

/** Which greeting suits an hour of the day. */
export function greetingKey(hour: number): 'morning' | 'afternoon' | 'evening' {
  return hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 18 ? 'afternoon' : 'evening'
}
