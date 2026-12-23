import { ref, computed } from 'vue'
import { trpc } from './trpc'
import { gradientCss } from './wallpaper-gradients'
import { fittedSize } from './wallpaper-size'

const BASE_URL = import.meta.env.VITE_API_URL ? import.meta.env.VITE_API_URL.replace(/\/trpc$/, '') : ''

type WallpaperState =
  | { kind: 'none' }
  | { kind: 'color'; value: string }
  | { kind: 'gradient'; id: string }
  | { kind: 'image'; url: string }

const state = ref<WallpaperState>({ kind: 'none' })
let loaded = false

async function loadImageUrl(): Promise<string> {
  const { token } = await trpc.wallpaper.createImageToken.query()
  return `${BASE_URL}/files/wallpaper-image?token=${encodeURIComponent(token)}`
}

async function refresh() {
  const w = await trpc.wallpaper.get.query()
  if (w.kind === 'color') {
    state.value = { kind: 'color', value: w.value }
  } else if (w.kind === 'gradient') {
    state.value = { kind: 'gradient', id: w.id }
  } else if (w.kind === 'image') {
    state.value = { kind: 'image', url: await loadImageUrl() }
  } else {
    state.value = { kind: 'none' }
  }
}

export function useWallpaper() {
  if (!loaded) {
    loaded = true
    refresh().catch(() => { state.value = { kind: 'none' } })
  }

  const backgroundStyle = computed<Record<string, string>>(() => {
    if (state.value.kind === 'color') {
      const style: Record<string, string> = { backgroundColor: state.value.value }
      return style
    }
    if (state.value.kind === 'gradient') {
      const css = gradientCss(state.value.id)
      return css ? { backgroundImage: css, backgroundSize: 'cover' } : {}
    }
    if (state.value.kind === 'image') {
      const style: Record<string, string> = {
        backgroundImage: `url(${JSON.stringify(state.value.url)})`,
        backgroundSize: 'cover',
        backgroundPosition: 'center',
      }
      return style
    }
    return {}
  })

  async function setColor(value: string) {
    await trpc.wallpaper.setColor.mutate({ value })
    state.value = { kind: 'color', value }
  }

  async function setGradient(id: string) {
    await trpc.wallpaper.setGradient.mutate({ id })
    state.value = { kind: 'gradient', id }
  }

  async function setImage(file: File) {
    file = await downscaleWallpaper(file)
    const data = await toBase64(file)
    await trpc.wallpaper.setImage.mutate({ data, mimeType: file.type })
    state.value = { kind: 'image', url: await loadImageUrl() }
  }

  async function clear() {
    await trpc.wallpaper.clear.mutate()
    state.value = { kind: 'none' }
  }

  const current = computed(() => state.value)

  return { backgroundStyle, current, setColor, setGradient, setImage, clear }
}

export async function toBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary)
}

/**
 * A large photo, resized to MAX_WALLPAPER_SIDE and re-encoded as WebP before
 * it is sent: decoding and painting it behind the whole interface is then
 * cheap. A small image, or one the browser cannot redraw, is kept as is.
 */
export async function downscaleWallpaper(file: File): Promise<File> {
  try {
    const bitmap = await createImageBitmap(file)
    const { w, h } = fittedSize(bitmap.width, bitmap.height)
    if (w === bitmap.width && h === bitmap.height && file.size < 1_500_000) {
      bitmap.close()
      return file
    }
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, w, h)
    bitmap.close()
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', 0.85))
    return blob && blob.size < file.size ? new File([blob], 'wallpaper.webp', { type: 'image/webp' }) : file
  } catch {
    return file
  }
}
