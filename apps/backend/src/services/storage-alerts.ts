import type { Severity } from './notifications'

// Storage alerts from what the worker already reports: LVM snapshots filling
// up, maintenance runs that failed, remote shares that are not mounted. Each
// check is authoritative: an alert on a snapshot deleted, a run replaced by a
// newer one or a share removed since closes.

type Finding = { target: string; message: string; severity: Severity }
type Outcome = { found: Finding[]; checked: string[]; authoritative: true }

/** A snapshot this full warns; this full is critical (it becomes invalid when full). */
export const LVM_SNAP_WARNING_PCT = 80
export const LVM_SNAP_CRITICAL_PCT = 95

export function lvmSnapshotAlerts(snaps: Array<{ name: string; origin: string; usedPct: number; invalid: boolean; merging: boolean }>): Outcome {
  const found: Finding[] = []
  const checked: string[] = []
  for (const s of snaps) {
    const target = `lvm-snap:${s.name}`
    checked.push(target)
    if (s.merging) continue
    if (s.invalid) {
      found.push({ target, severity: 'critical', message: `LVM snapshot ${s.name} of ${s.origin} is full and invalid: its data is lost, delete it` })
    } else if (s.usedPct >= LVM_SNAP_CRITICAL_PCT) {
      found.push({ target, severity: 'critical', message: `LVM snapshot ${s.name} of ${s.origin} is ${Math.round(s.usedPct)}% full: it becomes invalid when full` })
    } else if (s.usedPct >= LVM_SNAP_WARNING_PCT) {
      found.push({ target, severity: 'warning', message: `LVM snapshot ${s.name} of ${s.origin} is ${Math.round(s.usedPct)}% full` })
    }
  }
  return { found, checked, authoritative: true }
}

const TASK_NAMES: Record<string, string> = {
  smartShort: 'short SMART test', smartLong: 'long SMART test', raidCheck: 'RAID consistency check', zfsScrub: 'scrub', trim: 'TRIM',
}

type TaskResults = Record<string, { results: Array<{ device: string; status: string; message?: string }> | null }>

/** The latest run of each maintenance task: a device it failed on. A failed SMART self-test is critical. */
export function maintenanceAlerts(tasks: TaskResults): Outcome {
  const found: Finding[] = []
  const checked: string[] = []
  for (const [task, state] of Object.entries(tasks)) {
    for (const r of state.results ?? []) {
      const target = `${task}:${r.device}`
      checked.push(target)
      if (r.status !== 'failed' && r.status !== 'error') continue
      // A scrub that found errors already alerts from the pool (storage.zfs).
      if (task === 'zfsScrub' && r.status === 'failed') continue
      const what = TASK_NAMES[task] ?? task
      found.push({
        target,
        severity: task.startsWith('smart') && r.status === 'failed' ? 'critical' : 'warning',
        message: `The ${what} of ${r.device || 'the disks'} failed${r.message ? `: ${r.message}` : ''}`,
      })
    }
  }
  return { found, checked, authoritative: true }
}

const PERIOD_MS: Record<string, number> = { hourly: 3_600_000, daily: 86_400_000, weekly: 7 * 86_400_000 }

/**
 * A replication whose last run failed, or that has not succeeded for three of
 * its periods (a server down, a disk gone).
 */
export function replicationAlerts(
  rules: Array<{ id: string; source: string; every: string; enabled: boolean; target: { dataset: string; host?: string } }>,
  state: Record<string, { status?: string; message?: string; lastSuccess?: string; lastRun?: string }>,
  now = Date.now(),
): Outcome {
  const found: Finding[] = []
  const checked: string[] = []
  for (const r of rules) {
    const target = `replication:${r.id}`
    checked.push(target)
    if (!r.enabled) continue
    const s = state[r.id] ?? {}
    const where = r.target.host ? `${r.target.dataset} on ${r.target.host}` : r.target.dataset
    if (s.status === 'error') {
      found.push({ target, severity: 'warning', message: `The replication of ${r.source} to ${where} failed: ${s.message ?? 'unknown error'}` })
    } else if (s.lastRun && (!s.lastSuccess || now - Date.parse(s.lastSuccess) > 3 * (PERIOD_MS[r.every] ?? PERIOD_MS.daily!))) {
      found.push({ target, severity: 'warning', message: `The replication of ${r.source} to ${where} has not succeeded for three periods` })
    }
  }
  return { found, checked, authoritative: true }
}

/**
 * A remote share mounted at boot that is not mounted: its server was
 * unreachable or refused it. One mounted on first access is only mounted
 * while used, so it never alerts here.
 */
export function remoteMountAlerts(mounts: Array<{ kind: string; server: string; share: string; mountPoint: string; automount: boolean; mounted: boolean }>): Outcome {
  const found: Finding[] = []
  const checked: string[] = []
  for (const m of mounts) {
    const target = `remote:${m.mountPoint}`
    checked.push(target)
    if (m.automount || m.mounted) continue
    const what = m.kind === 'smb' ? `//${m.server}/${m.share}` : `${m.server}:${m.share}`
    found.push({ target, severity: 'warning', message: `The remote share ${what} is not mounted on ${m.mountPoint}: its server is unreachable or refused it` })
  }
  return { found, checked, authoritative: true }
}
