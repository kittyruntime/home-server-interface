// Gradient wallpapers: a few soft fields of light, the same in every theme
// (fixed colors, as an image would be). The server keeps the id only; an id
// this version does not know shows no wallpaper.

export type GradientId = 'aurora' | 'dawn' | 'lagoon' | 'dune' | 'forest' | 'nebula' | 'mist' | 'graphite'

export const GRADIENTS: Record<GradientId, string> = {
  aurora: [
    'radial-gradient(80% 70% at 15% 10%, #2dd4bf99, transparent 60%)',
    'radial-gradient(70% 80% at 90% 20%, #8b5cf6aa, transparent 60%)',
    'radial-gradient(90% 70% at 50% 110%, #0ea5e988, transparent 60%)',
    'linear-gradient(160deg, #0b1026, #111a3a 55%, #0a0f24)',
  ].join(', '),
  dawn: [
    'radial-gradient(70% 70% at 10% 0%, #fde2c8, transparent 60%)',
    'radial-gradient(70% 80% at 100% 30%, #f9a8d4cc, transparent 60%)',
    'radial-gradient(80% 70% at 30% 100%, #c4b5fdcc, transparent 60%)',
    'linear-gradient(150deg, #fff1e6, #fbd5e5 50%, #e4dcff)',
  ].join(', '),
  lagoon: [
    'radial-gradient(70% 70% at 0% 100%, #22d3eecc, transparent 60%)',
    'radial-gradient(80% 70% at 100% 0%, #3b82f6cc, transparent 60%)',
    'radial-gradient(60% 60% at 60% 60%, #a7f3d099, transparent 60%)',
    'linear-gradient(135deg, #0e7490, #1d4ed8)',
  ].join(', '),
  dune: [
    'radial-gradient(80% 70% at 0% 0%, #fde68a, transparent 60%)',
    'radial-gradient(70% 70% at 100% 100%, #ea580ccc, transparent 60%)',
    'radial-gradient(60% 60% at 70% 30%, #fca5a5aa, transparent 60%)',
    'linear-gradient(160deg, #fcd9a8, #e88e5a 60%, #b4532a)',
  ].join(', '),
  forest: [
    'radial-gradient(70% 70% at 20% 10%, #86efac99, transparent 60%)',
    'radial-gradient(80% 80% at 90% 90%, #0f766ecc, transparent 60%)',
    'linear-gradient(165deg, #14532d, #064e3b 55%, #022c22)',
  ].join(', '),
  nebula: [
    'radial-gradient(70% 70% at 80% 10%, #f472b6aa, transparent 60%)',
    'radial-gradient(80% 80% at 10% 80%, #6366f1bb, transparent 60%)',
    'radial-gradient(50% 50% at 50% 50%, #c084fc66, transparent 70%)',
    'linear-gradient(140deg, #1e0b2e, #2a0f45 50%, #0d0620)',
  ].join(', '),
  mist: [
    'radial-gradient(70% 70% at 10% 10%, #e0f2fe, transparent 60%)',
    'radial-gradient(70% 70% at 90% 80%, #ede9fe, transparent 60%)',
    'linear-gradient(150deg, #f8fafc, #e2e8f0)',
  ].join(', '),
  graphite: [
    'radial-gradient(70% 60% at 20% 0%, #ffffff22, transparent 60%)',
    'radial-gradient(80% 70% at 100% 100%, #94a3b833, transparent 60%)',
    'linear-gradient(160deg, #27272a, #18181b 60%, #0c0c0e)',
  ].join(', '),
}

export const GRADIENT_IDS = Object.keys(GRADIENTS) as GradientId[]

/** The CSS of a gradient wallpaper, or null for an id this version does not know. */
export function gradientCss(id: string): string | null {
  return Object.hasOwn(GRADIENTS, id) ? GRADIENTS[id as GradientId] : null
}
