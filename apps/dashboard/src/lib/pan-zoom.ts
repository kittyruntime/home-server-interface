// Zoom and position of the picture in the viewer. x and y are how far its
// center is from the middle of the screen.

export interface View { scale: number; x: number; y: number }
export interface Box { width: number; height: number }
export const FIT: View = { scale: 1, x: 0, y: 0 }
export const MAX_ZOOM = 8

const clamp = (v: number, limit: number) => Math.min(limit, Math.max(-limit, v)) || 0

/** Keeps the zoom in bounds, and the picture from leaving the screen. */
export function settle(v: View, picture: Box, screen: Box): View {
  const scale = Math.min(MAX_ZOOM, Math.max(1, v.scale))
  return {
    scale,
    x: clamp(v.x, Math.max(0, (picture.width * scale - screen.width) / 2)),
    y: clamp(v.y, Math.max(0, (picture.height * scale - screen.height) / 2)),
  }
}

/** Zooms keeping the point (px, py), from the middle of the screen, where it is. */
export function zoomAt(v: View, scale: number, px: number, py: number, picture: Box, screen: Box): View {
  const to = Math.min(MAX_ZOOM, Math.max(1, scale))
  const k = to / v.scale
  return settle({ scale: to, x: px - (px - v.x) * k, y: py - (py - v.y) * k }, picture, screen)
}

/** The size a picture has once fitted in the screen; a small one is not blown up. */
export function fitted(natural: Box, screen: Box): Box {
  if (!natural.width || !natural.height) return { width: 0, height: 0 }
  const k = Math.min(1, screen.width / natural.width, screen.height / natural.height)
  return { width: natural.width * k, height: natural.height * k }
}
