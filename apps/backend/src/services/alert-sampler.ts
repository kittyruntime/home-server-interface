import { prisma } from '@app/database'
import { uptime } from 'node:os'
import { leavesOf, type ZfsInfo, type ZfsPool } from './zfs-volumes'
import { requestSync } from '../nats'
import { dispatchEvent, type NotificationEvent, type Severity } from './notifications'
import { log } from '../utils/log'
import { BACKUP_ALERT_SOURCE, backupFindings, backupTargets, type BackupStatus } from './backup-status'
import { stacksWithIssues, type StackIssue } from './containerStacks'
import { getDockerStatus } from './docker-status'
import { lvmSnapshotAlerts, maintenanceAlerts, remoteMountAlerts, replicationAlerts } from './storage-alerts'

type CheckResult = { target: string; message: string; severity: Severity }
// authoritative: the check covers every target it can raise, so a target it
// no longer lists (a volume removed since) clears instead of staying open.
export type CheckOutcome = { found: CheckResult[]; checked: string[]; authoritative?: boolean }

/** The targets a check covered: for an authoritative check, also every target alerted before. */
export function checkedTargets(outcome: CheckOutcome, prev: Array<{ target: string }>): string[] {
  if (!outcome.authoritative) return outcome.checked
  return [...new Set([...outcome.checked, ...prev.map(p => p.target)])]
}
type Checker = { source: string; check: () => Promise<CheckOutcome> }

type RaidArray = {
  name: string
  level: string
  state: string
  devices: string[]
  active: number
  total: number
}

async function checkRaid(): Promise<CheckOutcome> {
  const res = await requestSync<{ raids: RaidArray[] }>('root.sys.blockdevices', {}, 15_000)
  const raids = res.raids ?? []
  const checked = raids.map(r => r.name)
  const found = raids
    .filter(r => !((r.state === 'active' || r.state === 'clean') && r.active === r.total))
    .map((r): CheckResult => ({
      target: r.name,
      message: `${r.active}/${r.total} devices active (${r.state})`,
      severity: r.active === 0 ? 'critical' : 'warning',
    }))
  return { found, checked }
}

// ZFS pools (lot 1): a pool not ONLINE, read/write/checksum errors on a disk,
// a scrub that found errors. Checked on every imported pool.
export function zfsAlerts(pools: ZfsPool[], complete = true): CheckOutcome {
  const found: CheckResult[] = []
  const checked: string[] = []
  for (const p of pools) {
    checked.push(`pool:${p.name}`)
    if (p.state !== 'ONLINE')
      found.push({ target: `pool:${p.name}`, message: `ZFS pool ${p.name} is ${p.state}`, severity: p.state === 'DEGRADED' ? 'warning' : 'critical' })
    for (const leaf of p.vdevs.flatMap(leavesOf)) {
      const disk = leaf.disk || leaf.name
      checked.push(`errors:${p.name}:${disk}`)
      const n = leaf.read + leaf.write + leaf.checksum
      if (n > 0) {
        found.push({ target: `errors:${p.name}:${disk}`, severity: 'warning',
          message: `${disk} in ${p.name}: ${leaf.read} read, ${leaf.write} write, ${leaf.checksum} checksum errors` })
      }
    }
    checked.push(`scrub:${p.name}`)
    if (p.scan.errors > 0)
      found.push({ target: `scrub:${p.name}`, message: `The last ${p.scan.kind} of ${p.name} found ${p.scan.errors} errors`, severity: 'warning' })
  }
  // A complete reading covers every imported pool: an alert on a pool exported
  // or repaired since then closes. After a failed read, nothing closes.
  return { found, checked, authoritative: complete }
}

async function checkZfs(): Promise<CheckOutcome> {
  const zfs = await requestSync<ZfsInfo>('root.zfs.list', {}, 20_000)
  return zfs.available ? zfsAlerts(zfs.pools, zfs.complete !== false) : { found: [], checked: [] }
}

// Consistency checks (scheduled from Storage > Maintenance, or the distro's own
// timer) report sectors that disagree between members. On RAID 5/6 any
// mismatch means silent corruption or a failing disk; on RAID 1/10 small
// counts can come from swap or unwritten areas, so it is only a warning.
async function checkRaidConsistency(): Promise<CheckOutcome> {
  const res = await requestSync<{ raids: Array<RaidArray & { mismatchCount?: number }> }>('root.sys.blockdevices', {}, 15_000)
  const withResult = (res.raids ?? []).filter(r => r.mismatchCount != null)
  const found = withResult
    .filter(r => (r.mismatchCount ?? 0) > 0)
    .map((r): CheckResult => ({
      target: r.name,
      message: `consistency check found ${r.mismatchCount} mismatched sectors`,
      severity: r.level === 'raid5' || r.level === 'raid6' ? 'critical' : 'warning',
    }))
  return { found, checked: withResult.map(r => r.name) }
}

// Storage descriptions (#37): a volume that differs from its description.
async function checkDescriptions(): Promise<CheckOutcome> {
  const { descriptionFindings } = await import('./storage-descriptions')
  const { descriptions } = await requestSync<{ descriptions: Parameters<typeof descriptionFindings>[0] }>('root.storage.descriptions', {}, 10_000)
  return descriptionFindings(descriptions)
}

// Expansions (#7): a finished one is announced once, then forgotten by the
// worker; a failed one stays until it is retried.
async function checkExpansions(): Promise<CheckOutcome> {
  const { expansionFindings } = await import('./expand-options')
  const { expansions } = await requestSync<{ expansions: Parameters<typeof expansionFindings>[0] }>('root.sys.expansions', {}, 10_000)
  const out = expansionFindings(expansions)
  for (const uuid of out.ack) await requestSync('root.sys.expansions.ack', { uuid }, 10_000).catch(() => {})
  return { found: out.found, checked: out.checked }
}

type BlockDevLite = { name: string; type: string }

type SmartAttr = { isCritical: boolean; raw: number }
type SmartResult = {
  available: boolean
  unsupported?: boolean
  healthPassed: boolean
  health?: 'passed' | 'failed' | 'unknown'
  warnings?: string[]
  attributes: SmartAttr[]
  nvme?: { criticalWarning: number; mediaErrors: number }
}

// Mirrors apps/dashboard/src/composables/useSmart.ts's smartStatus, same
// classification over the same already-computed (root-worker-side) data,
// duplicated here (not shared) since it's 6 lines and this is the only other
// place that needs it.
function deriveSmartStatus(s: SmartResult): 'passed' | 'warning' | 'failed' | 'unknown' {
  if (!s.available) return 'unknown'
  // Only an explicit failed status is a failure: devices without an overall
  // SMART status (virtio, many USB bridges) report "unknown" and never alert.
  const health = s.health ?? (s.healthPassed ? 'passed' : 'failed')
  if (health === 'failed') return 'failed'
  if (s.warnings?.length) return 'warning'
  if (s.attributes.some(a => a.isCritical && a.raw > 0)) return 'warning'
  if (s.nvme && (s.nvme.criticalWarning > 0 || s.nvme.mediaErrors > 0)) return 'warning'
  return health === 'passed' ? 'passed' : 'unknown'
}

async function checkSmart(): Promise<CheckOutcome> {
  const { devices } = await requestSync<{ devices: BlockDevLite[] }>('root.sys.blockdevices', {}, 15_000)
  const disks = (devices ?? []).filter(d => d.type === 'disk')
  const found: CheckResult[] = []
  const checked: string[] = []
  for (const d of disks) {
    let smart: SmartResult
    try {
      smart = await requestSync<SmartResult>('root.sys.smart', { device: d.name, noWake: true }, 15_000)
    } catch {
      continue // unreadable this tick: not checked, leave any existing alert alone
    }
    if (!smart.available) {
      // No SMART support is a final answer: count the disk as checked so a
      // stale alert (e.g. the false "failed" older versions raised for virtio
      // disks) is cleared. Standby or an open failure may change: leave it.
      if (smart.unsupported) checked.push(d.name)
      continue
    }
    checked.push(d.name)
    const status = deriveSmartStatus(smart)
    if (status === 'warning' || status === 'failed') {
      found.push({ target: d.name, message: `SMART status: ${status}`, severity: status === 'failed' ? 'critical' : 'warning' })
    }
  }
  return { found, checked }
}

async function getThresholds(): Promise<{ warning: number; critical: number }> {
  const row = await prisma.alertThreshold.findUnique({ where: { id: 'default' } })
  return {
    warning: row?.diskUsageWarningPercent ?? 80,
    critical: row?.diskUsageCriticalPercent ?? 90,
  }
}

// One Place can share a filesystem with another (two Places under the same
// mount): check each distinct path once, not once per Place, so a full
// filesystem doesn't produce N identical alerts for N Places on it.
async function checkDiskUsage(): Promise<CheckOutcome> {
  const places = await prisma.place.findMany({ select: { path: true } })
  const paths = [...new Set(places.map(p => p.path))]
  const { warning, critical } = await getThresholds()
  const found: CheckResult[] = []
  const checked: string[] = []
  for (const path of paths) {
    let usage: { total: number; free: number }
    try {
      usage = await requestSync<{ total: number; free: number }>('root.fs.diskusage', { path, allowedRoot: '' }, 15_000)
    } catch {
      continue // unreadable this tick (e.g. Place path temporarily gone): leave any existing alert alone
    }
    if (usage.total <= 0) continue
    checked.push(path)
    const usedPercent = ((usage.total - usage.free) / usage.total) * 100
    if (usedPercent >= critical) {
      found.push({ target: path, message: `Disk usage: ${usedPercent.toFixed(1)}% (critical, threshold ${critical}%)`, severity: 'critical' })
    } else if (usedPercent >= warning) {
      found.push({ target: path, message: `Disk usage: ${usedPercent.toFixed(1)}% (warning, threshold ${warning}%)`, severity: 'warning' })
    }
  }
  return { found, checked }
}

async function checkBackups(): Promise<CheckOutcome> {
  const status = await requestSync<BackupStatus>('root.backup.status', {}, 15_000)
  return { found: backupFindings(status), checked: backupTargets(status), authoritative: true }
}

async function checkLvmSnapshots(): Promise<CheckOutcome> {
  const { snapshots } = await requestSync<{ snapshots: Parameters<typeof lvmSnapshotAlerts>[0] }>('root.lvm.snapshots', {}, 30_000)
  return lvmSnapshotAlerts(snapshots ?? [])
}

async function checkReplication(): Promise<CheckOutcome> {
  const { rules, state } = await requestSync<{ rules: Parameters<typeof replicationAlerts>[0]; state: Parameters<typeof replicationAlerts>[1] }>('root.zfs.replication.list', {}, 15_000)
  return replicationAlerts(rules ?? [], state ?? {})
}

async function checkMaintenance(): Promise<CheckOutcome> {
  const { tasks } = await requestSync<{ tasks: Parameters<typeof maintenanceAlerts>[0] }>('root.sys.maintenance.get', {}, 10_000)
  return maintenanceAlerts(tasks ?? {})
}

// Just after boot, a share mounted at boot may still be on its way (its
// network, its server): nothing is checked, so nothing raises or clears.
const BOOT_GRACE_S = 600

async function checkRemoteMounts(): Promise<CheckOutcome> {
  if (uptime() < BOOT_GRACE_S) return { found: [], checked: [] }
  const { mounts } = await requestSync<{ mounts: Parameters<typeof remoteMountAlerts>[0] }>('root.mount.remote.list', {}, 10_000)
  return remoteMountAlerts(mounts ?? [])
}

const ISSUE: Record<StackIssue['kind'], (i: StackIssue) => string> = {
  restarting: i => `${i.container} keeps restarting (exit code ${i.exitCode})`,
  unhealthy: i => `${i.container} runs but fails its health check`,
  exited: i => `${i.container} stopped with an error (exit code ${i.exitCode})`,
  memory: i => `${i.container} was stopped: it ran out of memory`,
  start: i => `${i.container} could not start`,
}

/** One alert per app, whatever the number of its containers in trouble. */
export function appAlerts(apps: Array<{ name: string; issues: StackIssue[] }>): CheckOutcome {
  return {
    found: apps.filter(a => a.issues.length).map(a => ({ target: a.name, severity: 'warning', message: `${a.name}: ${a.issues.map(i => ISSUE[i.kind](i)).join('; ')}` })),
    checked: apps.map(a => a.name),
    authoritative: true, // a deleted app closes its alert
  }
}

async function checkApps(): Promise<CheckOutcome> {
  // Just after boot, apps wait for each other and for their network.
  if (uptime() < BOOT_GRACE_S || !(await getDockerStatus()).running) return { found: [], checked: [] }
  return appAlerts(await stacksWithIssues())
}

const WORKER_TARGET = 'root-worker'

/**
 * Whether the root worker answers. Every other check needs it and is skipped
 * when it is down, so without this one the server would look well. A second
 * try 30 s later lets a restart (an update) pass without an alert.
 */
export async function workerOutcome(
  ping: () => Promise<unknown> = () => requestSync('root.health', {}, 5_000),
  wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<CheckOutcome> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ping()
      return { found: [], checked: [WORKER_TARGET] }
    } catch {
      if (attempt === 0) await wait(30_000)
    }
  }
  return {
    found: [{ target: WORKER_TARGET, severity: 'critical', message: 'The root worker does not answer: disks, apps and backups can be neither read nor changed' }],
    checked: [WORKER_TARGET],
  }
}

const checkers: Checker[] = [
  { source: 'system.worker', check: () => workerOutcome() },
  { source: 'storage.raid', check: checkRaid },
  { source: 'storage.smart', check: checkSmart },
  { source: 'storage.raid-check', check: checkRaidConsistency },
  { source: 'storage.zfs', check: checkZfs },
  { source: 'storage.disk-usage', check: checkDiskUsage },
  { source: 'storage.expand', check: checkExpansions },
  { source: 'storage.description', check: checkDescriptions },
  { source: 'storage.lvm-snapshot', check: checkLvmSnapshots },
  { source: 'storage.maintenance', check: checkMaintenance },
  { source: 'storage.remote-mount', check: checkRemoteMounts },
  { source: 'storage.replication', check: checkReplication },
  { source: 'apps.state', check: checkApps },
  { source: BACKUP_ALERT_SOURCE, check: checkBackups },
]

// Pure diff between the previous alert set (source-scoped) and this tick's
// findings. Targets that were not checked are ignored (kept as-is).
export function diffAlerts(
  source: string,
  prev: Array<{ target: string; severity: string; message: string }>,
  checked: string[],
  found: Array<{ target: string; severity: Severity; message: string }>,
  now: string,
): { raised: NotificationEvent[]; cleared: NotificationEvent[] } {
  const checkedSet = new Set(checked)
  const foundByTarget = new Map(found.map(f => [f.target, f]))
  const raised: NotificationEvent[] = []
  const cleared: NotificationEvent[] = []
  for (const f of found) {
    const was = prev.find(p => p.target === f.target)
    if (!was || was.severity !== f.severity) {
      raised.push({ type: 'alert.raised', severity: f.severity, source, target: f.target, message: f.message, time: now })
    }
  }
  for (const p of prev) {
    if (!checkedSet.has(p.target) || foundByTarget.has(p.target)) continue
    cleared.push({ type: 'alert.cleared', severity: (p.severity as Severity), source, target: p.target, message: p.message, time: now })
  }
  return { raised, cleared }
}

// Persists one source's findings as alerts and dispatches raise/clear events.
// Also used by the volume guard (volume-guard.ts), which runs on its own loop.
export async function reconcileSource(source: string, outcome: CheckOutcome): Promise<void> {
  const { found } = outcome
  try {
    const prev = await prisma.alert.findMany({
      where: { source },
      select: { target: true, severity: true, message: true },
    })
    const checked = checkedTargets(outcome, prev)
    const now = new Date().toISOString()
    const { raised, cleared } = diffAlerts(source, prev, checked, found, now)
    // Reconcile: persist found (message+severity), delete cleared.
    if (cleared.length > 0) {
      await prisma.alert.deleteMany({ where: { source, target: { in: cleared.map(c => c.target) } } })
    }
    for (const f of found) {
      await prisma.alert.upsert({
        where: { source_target: { source, target: f.target } },
        create: { source, target: f.target, message: f.message, severity: f.severity },
        update: { message: f.message, severity: f.severity },
      })
    }
    for (const evt of [...raised, ...cleared]) void dispatchEvent(evt)
  } catch (e) {
    log.error({ err: e, source }, 'alert-sampler: failed to persist alerts') // non-fatal: sampler errors must not crash the server
  }
}

async function runChecks(): Promise<void> {
  for (const { source, check } of checkers) {
    let outcome: CheckOutcome | null
    try {
      outcome = await check()
    } catch {
      outcome = null // transient failure: leave this source's existing alerts as-is
    }
    if (outcome === null) continue
    await reconcileSource(source, outcome)
  }
}

export function startAlertSampler(): void {
  void runChecks()
  setInterval(() => { void runChecks() }, 5 * 60_000)
}
