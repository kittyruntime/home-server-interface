import { execFile } from 'node:child_process'
import os from 'node:os'
import { promisify } from 'node:util'
import { prisma } from '@app/database'
import { requestSync } from '../worker'
import { publicCatalogApps } from './catalog-source'
import { scanStacks } from './containerStacks'

// What the heartbeat says about how HSI is used, beyond the hardware. Only
// fixed values and ranges, never text typed on the server: no names, domains,
// addresses, paths or exact counts. A value HSI cannot read (the worker does
// not answer) is null, never a guess.

const run = promisify(execFile)

export const BUCKETS = ['0', '1', '2-5', '6-20', '21+'] as const
export type Bucket = typeof BUCKETS[number]

export function bucket(n: number): Bucket {
  return n <= 0 ? '0' : n === 1 ? '1' : n <= 5 ? '2-5' : n <= 20 ? '6-20' : '21+'
}

export const VIRTUALIZATIONS = [
  'none', 'kvm', 'qemu', 'vmware', 'microsoft', 'oracle', 'xen', 'bochs', 'parallels', 'amazon', 'google',
  'lxc', 'lxc-libvirt', 'openvz', 'docker', 'podman', 'systemd-nspawn', 'wsl', 'other',
] as const
export type Virtualization = typeof VIRTUALIZATIONS[number]

/** systemd-detect-virt's answer, one of a fixed list. */
export function virtualizationFrom(out: string | null): Virtualization | null {
  if (out === null) return null
  const v = out.trim()
  return (VIRTUALIZATIONS as readonly string[]).includes(v) ? v as Virtualization : 'other'
}

/** The kernel's major.minor (6.17), not its full build string. */
export function kernelFrom(release: string): string | null {
  return release.match(/^(\d{1,3}\.\d{1,3})/)?.[1] ?? null
}

/** The catalog ids of the installed apps, only those of the public catalog: "team/wiki" is another's. */
export function catalogIdsFrom(composeFiles: string[], known: Set<string>): string[] {
  const ids = new Set<string>()
  for (const content of composeFiles) {
    for (const m of content.matchAll(/hsi\.catalog\.id["']?\s*[:=]\s*["']?([a-z0-9][a-z0-9._-]{0,63})(?![a-z0-9._/-])/g)) {
      if (known.has(m[1])) ids.add(m[1])
    }
  }
  return [...ids].sort()
}

export type LastUpdate = 'none' | 'success' | 'rolled_back' | 'failed'

export function lastUpdateFrom(status: string | null | undefined): LastUpdate {
  if (!status) return 'none'
  if (status === 'success') return 'success'
  if (status === 'rolled-back') return 'rolled_back'
  return 'failed'
}

/** Alert sources are HSI's own fixed names (storage.raid, system.worker). */
const ALERT_SOURCE = /^[a-z][a-z0-9.-]{0,40}$/

export type Usage = {
  features: {
    https: 'local' | 'imported' | 'proxy' | 'off' | null
    standard_ports: boolean | null
    proxy: boolean | null
    firewall: boolean | null
    docker: boolean | null
    vms: boolean | null
    zfs: boolean | null
    raid: boolean | null
    lvm: boolean | null
    luks: boolean | null
    smb: boolean | null
    sftp: boolean | null
    two_factor: boolean
  }
  usage: { users: Bucket; places: Bucket; apps: Bucket | null; backup_plans: Bucket | null }
  catalog_apps: string[]
  reliability: { last_update: LastUpdate | null; worker_restarts: Bucket | null; alerts: Record<string, Bucket> }
  locales: Array<'en' | 'fr'>
  environment: { kernel: string | null; virtualization: Virtualization | null }
}

export type UsageDeps = {
  worker: <T>(subject: string, payload?: Record<string, unknown>) => Promise<T>
  command: (file: string, args: string[]) => Promise<string>
  composeFiles: () => Promise<string[]>
  catalogIds: () => string[]
  counts: () => Promise<{ users: number; places: number; twoFactor: number; locales: string[]; alerts: Array<{ source: string; count: number }> }>
  kernelRelease: () => string
}

const WORKER_TIMEOUT_MS = 4_000

export const defaultUsageDeps: UsageDeps = {
  worker: (subject, payload = {}) => requestSync(subject, payload, WORKER_TIMEOUT_MS),
  command: async (file, args) => (await run(file, args, { timeout: 4_000 })).stdout,
  composeFiles: async () => (await scanStacks()).map(s => s.content),
  catalogIds: () => publicCatalogApps().map(a => a.id),
  counts: async () => {
    const [users, places, twoFactor, prefs, alerts] = await Promise.all([
      prisma.user.count(),
      prisma.place.count(),
      prisma.userTwoFactor.count({ where: { enabledAt: { not: null } } }),
      prisma.user.findMany({ select: { preferences: true } }),
      prisma.alert.groupBy({ by: ['source'], _count: { _all: true } }),
    ])
    const locales = prefs.map(p => (p.preferences as { locale?: unknown } | null)?.locale).filter((l): l is string => typeof l === 'string')
    return { users, places, twoFactor, locales, alerts: alerts.map(a => ({ source: a.source, count: a._count._all })) }
  },
  kernelRelease: () => os.release(),
}

const orNull = async <T>(p: Promise<T>): Promise<T | null> => { try { return await p } catch { return null } }

export async function collectUsage(deps: UsageDeps = defaultUsageDeps): Promise<Usage> {
  const w = <T>(subject: string, payload?: Record<string, unknown>) => orNull(deps.worker<T>(subject, payload))
  const [tls, proxy, firewall, docker, vms, zfs, block, lvm, luks, smb, sftp, backup, update, compose, counts, restarts, virt] = await Promise.all([
    w<{ mode: Usage['features']['https']; standardPorts: boolean }>('root.tls.status'),
    w<{ enabled: boolean }>('root.proxy.status'),
    w<{ config: { enabled: boolean } }>('root.firewall.status'),
    w<{ installed: boolean; running: boolean }>('root.docker.status'),
    w<{ vms: unknown[] }>('root.vm.list'),
    w<{ pools: unknown[] }>('root.zfs.list'),
    w<{ raids?: unknown[] }>('root.sys.blockdevices'),
    w<{ lvs?: unknown[] }>('root.sys.lvm.info'),
    w<{ volumes?: unknown[] }>('root.volume.luks'),
    w<{ active: boolean }>('root.sharing.service'),
    w<{ active: boolean }>('root.sharing.sftp', { users: [] }),
    w<{ plans?: unknown[] }>('root.backup.status'),
    w<{ last: { status: string } | null }>('root.update.status'),
    orNull(deps.composeFiles()),
    deps.counts(),
    orNull(deps.command('systemctl', ['show', '-p', 'NRestarts', '--value', 'hsi-worker.service'])),
    // systemd-detect-virt prints "none" and exits 1 on bare metal.
    deps.command('systemd-detect-virt', []).catch((e: { stdout?: string }) => typeof e?.stdout === 'string' && e.stdout.trim() ? e.stdout : null),
  ])
  const restartCount = restarts !== null && /^\d+$/.test(restarts.trim()) ? Number(restarts.trim()) : null
  const alerts: Record<string, Bucket> = {}
  for (const a of counts.alerts) if (ALERT_SOURCE.test(a.source)) alerts[a.source] = bucket(a.count)
  return {
    features: {
      https: tls?.mode ?? null,
      standard_ports: tls ? Boolean(tls.standardPorts) : null,
      proxy: proxy ? Boolean(proxy.enabled) : null,
      firewall: firewall ? Boolean(firewall.config?.enabled) : null,
      docker: docker ? Boolean(docker.installed && docker.running) : null,
      vms: vms ? (vms.vms?.length ?? 0) > 0 : null,
      zfs: zfs ? (zfs.pools?.length ?? 0) > 0 : null,
      raid: block ? (block.raids?.length ?? 0) > 0 : null,
      lvm: lvm ? (lvm.lvs?.length ?? 0) > 0 : null,
      luks: luks ? (luks.volumes?.length ?? 0) > 0 : null,
      smb: smb ? Boolean(smb.active) : null,
      sftp: sftp ? Boolean(sftp.active) : null,
      two_factor: counts.twoFactor > 0,
    },
    usage: {
      users: bucket(counts.users),
      places: bucket(counts.places),
      apps: compose ? bucket(compose.length) : null,
      backup_plans: backup ? bucket(backup.plans?.length ?? 0) : null,
    },
    catalog_apps: compose ? catalogIdsFrom(compose, new Set(deps.catalogIds())) : [],
    reliability: {
      last_update: update ? lastUpdateFrom(update.last?.status) : null,
      worker_restarts: restartCount === null ? null : bucket(restartCount),
      alerts,
    },
    locales: [...new Set(counts.locales.filter((l): l is 'en' | 'fr' => l === 'en' || l === 'fr'))].sort(),
    environment: { kernel: kernelFrom(deps.kernelRelease()), virtualization: virtualizationFrom(virt) },
  }
}
