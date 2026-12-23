// Operation plans for storage (#36): the operations that are previewed before
// they run, and the summary of an executed plan kept in the audit log.

export const PLAN_OPS = [
  'format', 'part.init', 'part.create', 'part.delete',
  'pv.create', 'vg.create', 'lv.create', 'lv.remove', 'vg.remove',
  'mount', 'umount', 'mount.remote', 'mount.remote.remove', 'raid.create', 'raid.stop',
  'raid.fail', 'raid.remove', 'raid.add', 'import.assemble', 'import.activate',
  'zfs.import', 'zfs.watch', 'zfs.unwatch',
  'zfs.pool.create', 'zfs.pool.destroy', 'zfs.dataset.create', 'zfs.dataset.set', 'zfs.dataset.destroy',
  'zfs.key.load', 'zfs.key.unload', 'zfs.key.forget',
  'zfs.scrub', 'zfs.replace', 'zfs.clear', 'zfs.pool.add', 'zfs.pool.expand', 'zfs.pool.attach', 'zfs.zvol.create', 'zfs.zvol.resize', 'zfs.zvol.destroy',
  'lvm.snapshot.create', 'lvm.snapshot.destroy', 'lvm.snapshot.rollback', 'lvm.snapshot.restore', 'lvm.snapshot.rules',
  'disk.spindown', 'zfs.replication.save', 'zfs.replication.remove', 'zfs.userquota', 'volume.quota.enable', 'volume.userquota', 'volume.unlock', 'volume.lock', 'volume.forgetKey',
  'zfs.snapshot.create', 'zfs.snapshot.destroy', 'zfs.snapshot.rollback', 'zfs.snapshot.restore', 'zfs.snapshot.rules',
  'volume.expand', 'storage.reapply', 'removable.mount', 'removable.eject', 'storage.accept', 'system.identity', 'network.ipv4', 'firewall.apply',
  'tls.enable', 'tls.useLocal', 'tls.import', 'tls.proxy', 'tls.standardPorts',
  'proxy.enable', 'proxy.disable', 'proxy.settings',
  'backup.plan.save', 'backup.plan.remove', 'backup.repository.save', 'backup.repository.remove', 'backup.restore',
  'vm.create', 'vm.start', 'vm.shutdown', 'vm.destroy', 'vm.reboot', 'vm.autostart', 'vm.remove', 'vm.network', 'vm.update', 'network.bridge',
] as const

export type PlanOp = typeof PLAN_OPS[number]

export interface DeviceInfo { path: string; model?: string; serial?: string; size?: number; contents?: string }

export interface PlanStep {
  kind: string
  target: string
  summary: string
  command?: string[]
  diff?: string
  destructive?: boolean
  deferred?: boolean
  device?: DeviceInfo
  devices?: DeviceInfo[]
  onFailure?: string
}

export interface StepResult { status: string; error?: string; detail?: string }

export type PlanApplyResult = { ok: boolean; error?: string; steps: PlanStep[]; results: StepResult[]; warnings?: string[]; reply?: Record<string, unknown> }

export function planAuditMeta(op: string, steps: PlanStep[], results: StepResult[]) {
  return {
    op,
    steps: steps.map((s, i) => ({
      kind: s.kind,
      target: s.target,
      summary: s.summary,
      ...(s.command ? { command: s.command.join(' ') } : {}),
      ...(s.diff ? { diff: s.diff } : {}),
      ...(s.destructive ? { destructive: true } : {}),
      status: results[i]?.status ?? 'not-run',
      ...(results[i]?.error ? { error: results[i]!.error } : {}),
    })),
  }
}
