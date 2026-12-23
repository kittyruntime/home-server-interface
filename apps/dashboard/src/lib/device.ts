// What kind of screen this is, for the few choices CSS cannot make alone.

const matches = (query: string) => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches

/** A finger is the main pointer (phone, tablet), not merely available. */
export const coarsePointer = matches('(pointer: coarse)')

/**
 * Whether windows have room here. Under 640px wide they do not; nor on a phone
 * held sideways, wide enough but very short. That one is told by the screen,
 * whose size a keyboard that opens never changes, not by the page's height.
 */
export function roomForWindows(width: number, screenW: number, screenH: number, coarse: boolean): boolean {
  return width >= 640 && !(coarse && Math.min(screenW, screenH) < 500)
}
