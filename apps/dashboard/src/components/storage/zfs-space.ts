// Where a ZFS dataset's used space goes (usedby*): its own data, the blocks
// only its snapshots still hold (all of them together: a single snapshot's
// share is not knowable from this), its child datasets, its refreservation.

export type ZfsSpace = { dataset: number; snapshots: number; children: number; refReservation: number }
export type SpaceKey = keyof ZfsSpace
export type SpacePart = { key: SpaceKey; bytes: number; pct: number }

const ORDER: SpaceKey[] = ['dataset', 'snapshots', 'children', 'refReservation']

/** The parts that hold something, with their share of the used space; null
 *  when the worker did not say or nothing is used. */
export function spaceBreakdown(space: ZfsSpace | undefined): { total: number; parts: SpacePart[] } | null {
  if (!space) return null
  const total = ORDER.reduce((n, k) => n + Math.max(0, space[k]), 0)
  if (total <= 0) return null
  const keys = ORDER.filter(k => space[k] > 0)
  // A part beside others never reads 100% (0 reads "under 1%").
  const top = keys.length > 1 ? 99 : 100
  const parts = keys.map(key => ({ key, bytes: space[key], pct: Math.min(top, Math.round((space[key] / total) * 100)) }))
  return { total, parts }
}
