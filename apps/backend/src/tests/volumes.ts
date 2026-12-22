import assert from 'node:assert/strict'
import './setup'

// Disk labels (#32): trimmed, bounded, no control characters; empty removes.
{
  const { normalizeDiskLabel } = await import('../services/disk-labels')
  assert.equal(normalizeDiskLabel('  bay 3, top '), 'bay 3, top')
  assert.equal(normalizeDiskLabel('   '), null)
  assert.throws(() => normalizeDiskLabel('x'.repeat(41)), /40 characters/)
  assert.throws(() => normalizeDiskLabel('bay\n3'), /control characters/)
}

// Volumes (#40)
{
  const { buildVolumes } = await import('../services/volumes')
  const dev = (o: any) => ({ fstype: '', mountpoint: '', uuid: '', size: 4e12, model: '', isSystem: false, usageTotal: 0, usageUsed: 0, usageFree: 0, children: [], ...o })
  const lvNode = dev({ name: 'data-data', type: 'lvm', fstype: 'ext4', uuid: 'U-LV', mountpoint: '/srv/data', usageTotal: 4e12, usageUsed: 3.8e12, usageFree: 2e11 })
  const md0 = dev({ name: 'md0', type: 'raid1', fstype: 'LVM2_member', usage: 'lvm-pv', owner: 'data', children: [lvNode] })
  const devices = [
    dev({ name: 'sda', type: 'disk', isSystem: true, model: 'SSD', children: [dev({ name: 'sda1', type: 'part', isSystem: true, fstype: 'ext4', mountpoint: '/', uuid: 'U-ROOT', usageTotal: 5e11, usageFree: 2e11 }), dev({ name: 'sda2', type: 'part', isSystem: true, fstype: 'vfat', mountpoint: '/boot/efi', uuid: 'U-EFI' })] }),
    dev({ name: 'sdb', type: 'disk', model: 'WDC', serial: 'WD-1', children: [dev({ name: 'sdb1', type: 'part', fstype: 'linux_raid_member', usage: 'raid-member', owner: 'md0', children: [md0] })] }),
    dev({ name: 'sdc', type: 'disk', model: 'WDC', serial: 'WD-2', children: [dev({ name: 'sdc1', type: 'part', fstype: 'linux_raid_member', usage: 'raid-member', owner: 'md0', children: [md0] })] }),
    dev({ name: 'sdd', type: 'disk', model: 'Toshiba', serial: 'T-1', fstype: 'xfs', uuid: 'U-SCR', label: 'scratch', mountpoint: '', usage: 'filesystem' }),
    dev({ name: 'sde', type: 'disk', model: 'Seagate', serial: 'S-1', usage: 'free' }),
  ]
  const input = {
    devices,
    raids: [{ name: 'md0', level: 'raid1', state: 'active', devices: ['sdb1', 'sdc1'], active: 1, total: 2, resyncPercent: 42, syncAction: 'recovery' }],
    lvm: { pvs: [{ name: '/dev/md0', vgName: 'data', size: 4e12, free: 0 }], vgs: [{ name: 'data', size: 4e12, free: 0, pvCount: 1, lvCount: 1 }], lvs: [{ name: 'data', vgName: 'data', size: 4e12, path: '/dev/data/data' }] },
    guard: [{ mountPoint: '/srv/media', uuid: 'U-GONE', state: 'missing' as const, strayFiles: false }],
    holds: [],
    places: [{ id: 'p1', name: 'Photos', path: '/srv/data/photos' }, { id: 'p2', name: 'Root', path: '/srv' }],
    shares: [{ placeId: 'p1', name: 'photos' }],
    apps: [{ name: 'immich', sources: ['/srv/data/photos'] }],
  }
  const o = buildVolumes(input as any)

  // The mirrored LVM volume: once, full stack, both disks, issues.
  const data = o.volumes.find(v => v.id === 'U-LV')!
  assert.equal(data.name, 'data', 'LV name when there is no label')
  assert.equal(data.state, 'mounted')
  assert.equal(data.redundancy, 'raid1')
  assert.equal(data.tolerates, 1)
  assert.deepEqual(data.stack.map(s => s.kind), ['filesystem', 'lv', 'vg', 'array', 'partition', 'partition', 'disk', 'disk'])
  assert.deepEqual(data.disks.map(d => d.name), ['sdb', 'sdc'])
  assert.deepEqual(data.issues.map(i => i.kind).sort(), ['degraded', 'nearly-full', 'rebuilding'])
  assert.deepEqual(data.usedBy, { places: [{ id: 'p1', name: 'Photos' }], shares: ['photos'], apps: ['immich'] })
  assert.equal(o.volumes.filter(v => v.id === 'U-LV').length, 1, 'an array repeated under each member is one volume')

  // A member being rebuilt onto is not missing: a new RAID 5 builds its
  // parity that way ([3/2] with the third disk in recovery).
  const issuesWith = (r: any) => buildVolumes({ ...input, raids: [{ ...input.raids[0], ...r }] } as any).volumes.find(v => v.id === 'U-LV')!.issues
  const building = issuesWith({ level: 'raid5', active: 2, total: 3, members: [{ name: 'sdb1', role: 'active' }, { name: 'sdc1', role: 'active' }, { name: 'sdd1', role: 'active' }] })
  assert.deepEqual(building.filter(i => i.kind !== 'nearly-full').map(i => i.text), ['md0 is rebuilding (42%)'])
  // The worker names the disk being rebuilt onto: present, not missing.
  const named = issuesWith({ level: 'raid1', active: 1, total: 2, members: [{ name: 'sdb1', role: 'active' }, { name: 'sdc1', role: 'rebuilding' }] })
  assert.ok(!named.some(i => i.kind === 'degraded'), 'a rebuilding member is not missing')
  // One rebuilding, one really gone.
  const oneGone = issuesWith({ level: 'raid6', active: 2, total: 4, members: [{ name: 'sdb1', role: 'active' }, { name: 'sdc1', role: 'active' }, { name: 'sdd1', role: 'active' }, { name: 'sde1', role: 'faulty' }] })
  assert.ok(oneGone.some(i => i.text === 'md0 is missing 1 of 4 disks'))

  // Whole-disk filesystem, not mounted, named by its label.
  const scr = o.volumes.find(v => v.id === 'U-SCR')!
  assert.equal(scr.name, 'scratch')
  assert.equal(scr.state, 'not-mounted')
  assert.equal(scr.redundancy, 'none')
  assert.equal(scr.space, undefined)

  // Missing #3 volume, first in the list.
  assert.equal(o.volumes[0]!.state, 'missing')
  assert.equal(o.volumes[0]!.mountPoint, '/srv/media')
  assert.equal(o.volumes[0]!.name, 'media')

  // System disk excluded, summarised; free disks listed.
  assert.ok(!o.volumes.some(v => v.mountPoint === '/' || v.mountPoint === '/boot/efi'))
  assert.equal(o.system?.free, 2e11)
  assert.deepEqual(o.freeDisks.map(d => d.name), ['sde'])

  // A Place on /srv (no volume) attaches to nothing; nested places go to the most specific volume.
  assert.ok(!o.volumes.some(v => v.usedBy.places.some(p => p.id === 'p2')))

  // No RAID and no LVM, as in an LXC container: no crash, no volume.
  const bare = buildVolumes({ ...input, devices: [], raids: [], lvm: { pvs: [], vgs: [], lvs: [] }, guard: [] } as any)
  assert.deepEqual(bare.volumes, [], 'no devices: no volume')
}

// A VG spanning a mirror and a plain partition has no redundancy.
{
  const { buildVolumes } = await import('../services/volumes')
  const dev = (o: any) => ({ fstype: '', mountpoint: '', uuid: '', size: 1e12, model: '', isSystem: false, usageTotal: 0, usageUsed: 0, usageFree: 0, children: [], ...o })
  const lv = dev({ name: 'big-vol', type: 'lvm', fstype: 'ext4', uuid: 'U-BIG', mountpoint: '/srv/big', usageTotal: 2e12, usageUsed: 1e12, usageFree: 1e12 })
  const md1 = dev({ name: 'md1', type: 'raid1', fstype: 'LVM2_member', usage: 'lvm-pv', owner: 'big', children: [lv] })
  const o = buildVolumes({
    devices: [
      dev({ name: 'sdb', type: 'disk', children: [dev({ name: 'sdb1', type: 'part', fstype: 'linux_raid_member', usage: 'raid-member', owner: 'md1', children: [md1] })] }),
      dev({ name: 'sdc', type: 'disk', children: [dev({ name: 'sdc1', type: 'part', fstype: 'linux_raid_member', usage: 'raid-member', owner: 'md1', children: [md1] })] }),
      dev({ name: 'sdd', type: 'disk', children: [dev({ name: 'sdd1', type: 'part', fstype: 'LVM2_member', usage: 'lvm-pv', owner: 'big', children: [lv] })] }),
    ],
    raids: [{ name: 'md1', level: 'raid1', state: 'active', devices: ['sdb1', 'sdc1'], active: 2, total: 2 }],
    lvm: { pvs: [{ name: '/dev/md1', vgName: 'big', size: 1e12, free: 0 }, { name: '/dev/sdd1', vgName: 'big', size: 1e12, free: 0 }], vgs: [{ name: 'big', size: 2e12, free: 0, pvCount: 2, lvCount: 1 }], lvs: [{ name: 'vol', vgName: 'big', size: 2e12, path: '/dev/big/vol' }] },
    guard: [], holds: [], places: [], shares: [], apps: [],
  } as any)
  assert.equal(o.volumes.length, 1)
  const v = o.volumes[0]!
  assert.equal(v.name, 'vol')
  assert.equal(v.redundancy, 'none', 'a PV outside the mirror removes the redundancy')
  assert.equal(v.tolerates, 0)
  assert.deepEqual(v.disks.map(d => d.name), ['sdb', 'sdc', 'sdd'])
  assert.deepEqual(v.issues, [])
}

// An LVM snapshot (same filesystem UUID as its volume, mounted read-only for a
// browse) and LVM's -real/-cow devices are never volumes, and never stand in
// for the volume.
{
  const { buildVolumes } = await import('../services/volumes')
  const dev = (o: any) => ({ fstype: '', mountpoint: '', uuid: '', size: 1e12, model: '', isSystem: false, usageTotal: 0, usageUsed: 0, usageFree: 0, children: [], ...o })
  const snap = dev({ name: 'vg0-data--hsi--manual--1', type: 'lvm', fstype: 'ext4', uuid: 'U-D', mountpoint: '/run/hsi/lvm-snap/vg0-x', lvmRole: 'snapshot' })
  const real = dev({ name: 'vg0-data-real', type: 'lvm', fstype: 'ext4', uuid: 'U-D', lvmRole: 'internal', children: [
    dev({ name: 'vg0-data', type: 'lvm', fstype: 'ext4', uuid: 'U-D', mountpoint: '/srv/data', usageTotal: 1e12, usageUsed: 1e11, usageFree: 9e11 }), snap] })
  const cow = dev({ name: 'vg0-data--hsi--manual--1-cow', type: 'lvm', lvmRole: 'internal', children: [snap] })
  const o = buildVolumes({
    devices: [dev({ name: 'sdb', type: 'disk', fstype: 'LVM2_member', usage: 'lvm-pv', owner: 'vg0', children: [real, cow] })],
    raids: [],
    lvm: { pvs: [{ name: '/dev/sdb', vgName: 'vg0' }], vgs: [{ name: 'vg0' }], lvs: [{ name: 'data', vgName: 'vg0' }] },
    guard: [], holds: [], places: [], shares: [], apps: [],
  } as any)
  assert.deepEqual(o.volumes.map(v => [v.name, v.mountPoint]), [['data', '/srv/data']], 'one volume, the real one, even with its snapshot mounted')
  assert.deepEqual(o.volumes[0]!.disks.map(d => d.name), ['sdb'])
}

// Volumes review fixes: only real data filesystems, unique ids, holds waiting
// for Resume, system mounts not flagged by the worker, empty devices.
{
  const { buildVolumes } = await import('../services/volumes')
  const dev = (o: any) => ({ fstype: '', mountpoint: '', uuid: '', size: 1e12, model: '', isSystem: false, usageTotal: 0, usageUsed: 0, usageFree: 0, children: [], ...o })
  const o = buildVolumes({
    devices: [
      dev({ name: 'loop0', type: 'loop', fstype: 'squashfs', mountpoint: '/snap/core/1', uuid: '', usageTotal: 1e8, usageUsed: 1e8, usageFree: 0 }),
      dev({ name: 'mmcblk0', type: 'disk', children: [
        dev({ name: 'mmcblk0p1', type: 'part', fstype: 'vfat', mountpoint: '/boot/firmware', uuid: 'U-FW' }),
        dev({ name: 'mmcblk0p2', type: 'part', fstype: 'ext4', mountpoint: '/', uuid: 'U-ROOT', usageTotal: 3e10, usageFree: 1e10 }),
      ] }),
      dev({ name: 'sdb', type: 'disk', children: [dev({ name: 'sdb1', type: 'part', fstype: 'crypto_LUKS', uuid: 'U-LUKS' })] }),
      dev({ name: 'sdc', type: 'disk', fstype: 'btrfs', uuid: 'U-BTR', mountpoint: '/srv/pool', usageTotal: 2e12, usageUsed: 1e11, usageFree: 1.9e12 }),
      dev({ name: 'sdd', type: 'disk', fstype: 'btrfs', uuid: 'U-BTR' }),
      dev({ name: 'sde', type: 'disk', fstype: 'ext4', uuid: 'U-BACK', mountpoint: '/srv/back', usageTotal: 1e12, usageUsed: 1e11, usageFree: 9e11 }),
      dev({ name: 'sdf', type: 'disk', size: 0, usage: 'free' }),
      dev({ name: 'sdg', type: 'disk', usage: 'free' }),
    ],
    raids: [], lvm: { pvs: [], vgs: [], lvs: [] },
    guard: [], holds: [{ mountPoint: '/srv/back', reason: 'The volume came back', status: 'back' }],
    places: [], shares: [], apps: [],
  } as any)
  const mounts = o.volumes.map(v => v.mountPoint)
  assert.ok(!mounts.includes('/snap/core/1'), 'snap loop devices are not volumes')
  assert.ok(!mounts.includes('/') && !mounts.includes('/boot/firmware'), 'system mounts are not volumes even when not flagged')
  assert.ok(!o.volumes.some(v => v.fstype === 'crypto_LUKS'), 'a LUKS container is not a mountable volume')
  assert.equal(new Set(o.volumes.map(v => v.id)).size, o.volumes.length, 'volume ids are unique')
  assert.equal(o.system?.free, 1e10)
  const back = o.volumes.find(v => v.mountPoint === '/srv/back')!
  assert.ok(back.issues.some(i => i.kind === 'blocked'), 'a hold waiting for Resume is an issue')
  assert.deepEqual(o.freeDisks.map(d => d.name), ['sdg'], 'an empty device is not a free disk')
}

// Storage activity (#40): audit rows of an object, with their plan steps.
{
  const { activityEntries } = await import('../services/storage-activity')
  const at = new Date('2026-09-30T10:00:00Z')
  const rows = [
    { id: 'a1', action: 'storage.execute', target: 'sdb1', success: true, createdAt: at, user: { username: 'admin' },
      meta: JSON.stringify({ input: {}, plan: { op: 'format', steps: [{ kind: 'run', target: '/dev/sdb1', summary: 'Format', status: 'done' }] } }) },
    { id: 'a2', action: 'storage.mount', target: 'sdb1', success: false, createdAt: at, user: null, meta: '{not json' },
  ]
  const out = activityEntries(rows as any)
  assert.deepEqual(out[0], { id: 'a1', action: 'storage.execute', target: 'sdb1', success: true, at: at.toISOString(), user: 'admin', op: 'format', steps: [{ summary: 'Format', status: 'done' }] })
  assert.deepEqual(out[1], { id: 'a2', action: 'storage.mount', target: 'sdb1', success: false, at: at.toISOString(), user: null })
}

// Activity lists what ran, not the previews shown before it.
{
  const { activityWhere } = await import('../services/storage-activity')
  assert.deepEqual(activityWhere(['sdb1']), { target: { in: ['sdb1'] }, action: { notIn: ['storage.plan'] } })
  // An array's member operations are logged under the member device; the
  // array is found through the input they carry.
  assert.deepEqual(activityWhere(['md0', '/dev/md0'], ['md0']), {
    OR: [{ target: { in: ['md0', '/dev/md0'] } }, { meta: { contains: '"name":"md0"' } }],
    action: { notIn: ['storage.plan'] },
  })
}

// The volumes page reuses the guard loop's last volume states instead of
// running the worker's (mounting, state-saving) check on every open.
{
  const { createVolumeCache } = await import('../services/volume-guard')
  let calls = 0, now = 1000
  const cache = createVolumeCache(async () => { calls++; return [{ mountPoint: '/srv', uuid: 'u', state: 'ok' as const, strayFiles: false }] }, () => now)
  await cache.get()
  assert.equal(calls, 1, 'first read fetches')
  cache.set([{ mountPoint: '/srv', uuid: 'u', state: 'missing', strayFiles: false }])
  now += 30_000
  assert.equal((await cache.get())[0]!.state, 'missing', 'a recent guard result is reused')
  assert.equal(calls, 1)
  now += 120_000
  await cache.get()
  assert.equal(calls, 2, 'a stale result is fetched again')
}

// Volume details: RAID 4 tolerance, resync wording, a guarded volume present
// but not mounted keeps what uses it.
{
  const { buildVolumes } = await import('../services/volumes')
  const dev = (o: any) => ({ fstype: '', mountpoint: '', uuid: '', size: 1e12, model: '', isSystem: false, usageTotal: 0, usageUsed: 0, usageFree: 0, children: [], ...o })
  const md4 = dev({ name: 'md4', type: 'raid4', fstype: 'ext4', uuid: 'U-R4', mountpoint: '/srv/r4', usageTotal: 3e12, usageUsed: 1e12, usageFree: 2e12 })
  const o = buildVolumes({
    devices: [
      dev({ name: 'sdb', type: 'disk', children: [dev({ name: 'sdb1', type: 'part', fstype: 'linux_raid_member', children: [md4] })] }),
      dev({ name: 'sdc', type: 'disk', fstype: 'ext4', uuid: 'U-G' }),
    ],
    raids: [{ name: 'md4', level: 'raid4', state: 'active', active: 3, total: 3, resyncPercent: 12, syncAction: 'resync' }],
    lvm: { pvs: [], vgs: [], lvs: [] },
    guard: [{ mountPoint: '/srv/guarded', uuid: 'U-G', state: 'missing' }],
    holds: [],
    places: [{ id: 'p1', name: 'Archive', path: '/srv/guarded/archive' }],
    shares: [], apps: [],
  } as any)
  const r4 = o.volumes.find(v => v.id === 'U-R4')!
  assert.equal(r4.redundancy, 'raid4')
  assert.equal(r4.tolerates, 1)
  assert.match(r4.issues.find(i => i.kind === 'rebuilding')!.text, /resyncing/)
  const g = o.volumes.find(v => v.id === 'U-G')!
  assert.equal(g.state, 'not-mounted')
  assert.deepEqual(g.usedBy.places, [{ id: 'p1', name: 'Archive' }], 'a guarded volume keeps its Places while not mounted')
}
