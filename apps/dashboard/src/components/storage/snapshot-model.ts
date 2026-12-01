// Pure helpers of the Snapshots section (ZFS datasets and LVM volumes).
/** `dataset`: what it is a snapshot of (a ZFS dataset, or vg/lv). */
export type Snap = { name: string; dataset: string; short: string; created: number; used: number; refer: number
  type?: 'zfs' | 'lvm'; usedPct?: number; invalid?: boolean; merging?: boolean }
export type LvmSnap = { name: string; vg: string; short: string; origin: string; size: number; usedPct: number; created: number; invalid: boolean; merging?: boolean }

/** An LVM snapshot as a row: its used space is how much of its copy-on-write space is taken. */
export function fromLvm(s: LvmSnap): Snap {
  return { name: s.name, dataset: s.origin, short: s.short, created: s.created, used: Math.round((s.size * s.usedPct) / 100), refer: 0,
    type: 'lvm', usedPct: s.usedPct, invalid: s.invalid, merging: !!s.merging }
}
export type SnapKind = 'manual' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'repl' | 'other'

/** Each dataset with its snapshots, newest first, and the space they hold. */
export function byDataset(snaps: Snap[], datasets: string[]) {
  return datasets.map(dataset => {
    const mine = snaps.filter(s => s.dataset === dataset).sort((a, b) => b.created - a.created)
    return { dataset, snaps: mine, used: mine.reduce((n, s) => n + s.used, 0) }
  })
}

/** Who took a snapshot: HSI by hand, an HSI schedule, or something else. */
export function snapKind(short: string): SnapKind {
  // ZFS: hsi-<kind>-...; LVM: <volume>-hsi-<kind>-...
  // A replication's base: hsi-repl-<rule>-...
  if (/^hsi-repl-[0-9a-f]{8}-[0-9]/.test(short)) return 'repl'
  const m = /(?:^|-)hsi-(manual|hourly|daily|weekly|monthly)-[0-9]/.exec(short)
  return m ? (m[1] as SnapKind) : 'other'
}

/** "a/b" as the breadcrumbs a, a/b. */
export function crumbs(path: string) {
  const parts = path.split('/').filter(Boolean)
  return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }))
}

export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)
