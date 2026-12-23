import { formatBytes as fmtBytes } from './file-details'

// What an app or a VM uses, as the few figures its row shows.

export type Meter = {
  key: 'cpu' | 'memory' | 'disk'
  value: string
  /** How full the bar is, 0 to 100. */
  pct: number
  /** Close to its limit, and that is worth a look. */
  high: boolean
  /** The value in full, for the tooltip. */
  detail: { key: string; params: Record<string, string> }
}

export const fmtPct = (pct: number) => (pct > 0 && pct < 1 ? '< 1 %' : `${Math.round(pct)} %`)
const HIGH = 90
const share = (used: number, total: number) => (total > 0 ? Math.min(100, (used / total) * 100) : 0)

type ContainerUse = { name: string; cpuPct: number; memory: number }

/** An app uses what its containers use together, of the whole server; none while it is off. */
export function appMeters(observed: Array<{ name: string }>, stats: { containers: ContainerUse[]; memory: number } | null): Meter[] {
  const names = new Set(observed.map(c => c.name))
  const own = stats?.containers.filter(c => names.has(c.name)) ?? []
  if (!stats || !own.length) return []
  const cpu = own.reduce((n, c) => n + c.cpuPct, 0)
  const memory = own.reduce((n, c) => n + c.memory, 0)
  return [
    { key: 'cpu', value: fmtPct(cpu), pct: Math.min(100, cpu), high: cpu >= HIGH, detail: { key: 'usage.appCpu', params: { pct: fmtPct(cpu) } } },
    { key: 'memory', value: fmtBytes(memory), pct: share(memory, stats.memory), high: share(memory, stats.memory) >= HIGH, detail: { key: 'usage.appMemory', params: { used: fmtBytes(memory), total: fmtBytes(stats.memory) } } },
  ]
}

type VmUseLike = { cpuPct: number | null; memory: number | null; memoryFrom: string; disks: Array<{ capacity: number; used: number }> }

/** A VM's CPU and memory while it runs, of what it was given, and its disks at any time. */
export function vmMeters(vm: { cpus: number; memoryMiB: number }, use: VmUseLike | undefined): Meter[] {
  if (!use) return []
  const out: Meter[] = []
  if (use.cpuPct !== null) {
    out.push({ key: 'cpu', value: fmtPct(use.cpuPct), pct: use.cpuPct, high: use.cpuPct >= HIGH, detail: { key: 'usage.vmCpu', params: { pct: fmtPct(use.cpuPct), n: String(vm.cpus) } } })
  }
  if (use.memory !== null) {
    const total = vm.memoryMiB * 1024 * 1024
    out.push({ key: 'memory', value: fmtBytes(use.memory), pct: share(use.memory, total),
      // Seen from the server, a VM fills its memory with time and never gives it back.
      high: use.memoryFrom === 'guest' && share(use.memory, total) >= HIGH, detail: {
        key: use.memoryFrom === 'guest' ? 'usage.vmMemoryGuest' : 'usage.vmMemoryHost', params: { used: fmtBytes(use.memory), total: fmtBytes(total) } } })
  }
  const used = use.disks.reduce((n, d) => n + d.used, 0)
  const capacity = use.disks.reduce((n, d) => n + d.capacity, 0)
  if (used > 0 && capacity > 0) {
    out.push({ key: 'disk', value: fmtBytes(used), pct: share(used, capacity), high: false, detail: { key: 'usage.vmDisk', params: { used: fmtBytes(used), total: fmtBytes(capacity) } } })
  }
  return out
}
