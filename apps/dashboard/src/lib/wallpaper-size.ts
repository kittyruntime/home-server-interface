/** The longest side a wallpaper keeps: wider than most screens, far lighter than a photo. */
export const MAX_WALLPAPER_SIDE = 2560

/** The size of a w by h image fitted in max on its longest side, never enlarged. */
export function fittedSize(w: number, h: number, max = MAX_WALLPAPER_SIDE): { w: number; h: number } {
  const scale = Math.min(1, max / Math.max(w, h))
  return { w: Math.round(w * scale), h: Math.round(h * scale) }
}
