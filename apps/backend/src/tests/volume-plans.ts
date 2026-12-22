import assert from 'node:assert/strict'
import { TimeoutError } from '@nats-io/transport-node'
import './setup'

// Plan follow-ups (#36): apps, shares, users.
{
  const ap = await import('../services/app-plan')
  const stacks: Record<string, string> = {
    web: 'services:\n  web:\n    image: nginx:1.27\n',
    broken: 'services: [unclosed\n',
    duo: 'services:\n  db:\n    image: postgres:16\n  app:\n    image: ghcr.io/x/app:2\n',
  }
  const fx = async () => undefined
  const deps: any = {
    stackPath: (n: string) => `/opt/containers/${n}/compose.yaml`,
    readStack: async (n: string) => stacks[n] ?? null,
    findPlace: async () => null, placeAtPath: async () => false, catalog: () => undefined, secret: () => 'x',
    effects: { writeStack: fx, removeStackDir: fx, mkdirp: fx, createPlace: fx, validate: fx, publishJob: async () => 'job-1' },
  }
  // A hand-broken compose file is a clear error, not an internal one.
  await assert.rejects(ap.buildAppPlan('app.apply', { name: 'broken' }, deps), (e: any) => e.code === 'BAD_REQUEST' && /not valid YAML/.test(e.message))
  // Every service image is named.
  const duo = await ap.buildAppPlan('app.start', { name: 'duo' }, deps)
  assert.match(duo.steps[0]!.summary, /postgres:16/)
  assert.match(duo.steps[0]!.summary, /ghcr\.io\/x\/app:2/)
  // Saving the same content says so.
  const same = await ap.buildAppPlan('app.save', { name: 'web', raw: stacks.web }, deps)
  assert.match(same.steps[0]!.summary, /No change/)
  // The form's name must be the app's name.
  const data = { name: 'other', image: 'nginx:1', ports: [], envs: [], volumes: [], networkNames: [], labels: [], capAdd: [], capDrop: [], extraHosts: [], restartPolicy: 'unless-stopped', hostname: null, user: null, command: null, cpuLimit: null, memoryLimit: null }
  await assert.rejects(ap.buildAppPlan('app.save', { name: 'web', data }, deps), /name/i)
  // Secrets in flow lists (command: ["--password=x"]) are masked.
  const masked = ap.maskSecrets('    command: ["--db-password=hunter2", "--port=80"]\n')
  assert.ok(!masked.includes('hunter2') && masked.includes('--port=80'), masked)

  // Share plans: an unexpected worker failure is a server error.
  const { workerError } = await import('../services/sharing-plan')
  assert.throws(() => workerError(Object.assign(new Error('nats: timeout'), {})), (e: any) => e.code === 'INTERNAL_SERVER_ERROR')
  assert.throws(() => workerError(Object.assign(new Error('invalid share name'), { code: 'ERR' })), (e: any) => e.code === 'BAD_REQUEST')

  // User creation: a failed database write after the worker plan ran is
  // reported with the steps that ran (so it is audited), not thrown away.
  const up = await import('../services/user-plan')
  const res = await up.applyUserCreate({ username: 'alice', password: 'pw123456', samba: true }, 'f', {
    worker: async () => ({ ok: true, steps: [{ kind: 'run', target: 'alice', summary: 'useradd' }], results: [{ status: 'done' }] }),
    smbdInstalled: async () => true, shareDefs: async () => [], currentShareDefs: async () => [],
    serialize: (fn: any) => fn(), resync: async () => {},
    commit: async () => { throw new Error('Unique constraint failed') },
  } as any)
  assert.equal(res.ok, false)
  assert.equal(res.results.at(-1)!.status, 'failed')
  assert.match(res.error!, /Unique constraint/)
  assert.equal(res.steps.length, 2, 'the worker step and the HSI user step')
}

// Create volume (#40): one plan from the worker chain, a Place and a share.
{
  const vp = await import('../services/volume-plan')
  const calls: string[] = []
  const volStep = { kind: 'run', target: '/dev/md0', summary: 'Create the array' }
  const smbStep = { kind: 'update', target: '/etc/nasui/samba/smb.conf', summary: 'Update the Samba configuration' }
  const deps = (over: Record<string, unknown> = {}): any => ({
    isAdmin: true,
    smbdInstalled: async () => true,
    shareDefs: async () => [],
    serialize: async (fn: any) => fn(),
    resync: async () => { calls.push('resync') },
    createPlace: async () => { calls.push('place'); return { id: 'p-new' } },
    createShare: async (id: string) => { calls.push(`share:${id}`) },
    worker: async (subject: string, payload: any) => {
      calls.push(`${subject}:${payload.op}`)
      if (subject === 'root.plan.preview') return payload.op === 'smb.sync' ? { steps: [smbStep], fingerprint: 's1' } : { steps: [volStep], fingerprint: 'v1' }
      return { ok: true, steps: payload.op === 'smb.sync' ? [smbStep] : [volStep], results: [{ status: 'done' }] }
    },
    ...over,
  })
  const input = { volume: { disks: ['sdf', 'sdg'], mountpoint: '/srv/data' }, place: { name: 'Data' }, share: { smbName: 'data' } }

  const pv = await vp.previewVolume(input as any, deps())
  assert.deepEqual(pv.steps.map(s => s.summary), ['Create the array', 'Create the Place "Data" on /srv/data', 'Update the Samba configuration'])

  calls.length = 0
  const ok = await vp.applyVolume(input as any, pv.fingerprint, deps())
  assert.equal(ok.ok, true)
  assert.ok(calls.indexOf('place') < calls.indexOf('share:p-new'), 'the Place exists before its share')
  assert.equal(ok.reply?.placeId, 'p-new')

  // A failed worker plan: no Place, no share.
  calls.length = 0
  const failed = await vp.applyVolume(input as any, pv.fingerprint, deps({
    worker: async (subject: string, payload: any) => subject === 'root.plan.preview'
      ? (payload.op === 'smb.sync' ? { steps: [smbStep], fingerprint: 's1' } : { steps: [volStep], fingerprint: 'v1' })
      : { ok: false, error: 'mkfs failed', steps: [volStep], results: [{ status: 'failed', error: 'mkfs failed' }] },
  }))
  assert.equal(failed.ok, false)
  assert.ok(!calls.includes('place'), 'no Place after a failed volume')
  assert.deepEqual(failed.results.slice(-2).map(r => r.status), ['not-run', 'not-run'])

  // A failed Place write: the share does not run.
  const noPlace = await vp.applyVolume(input as any, pv.fingerprint, deps({ createPlace: async () => { throw new Error('path taken') } }))
  assert.equal(noPlace.ok, false)
  assert.deepEqual(noPlace.results.slice(-2).map(r => r.status), ['failed', 'not-run'])

  // The share fails after the disks were erased: a partial result, not an error
  // that reads as "nothing happened".
  const applyOk = (op: string) => ({ ok: true, steps: [volStep], results: [{ status: 'done' }], reply: { mountpoint: '/srv/data' }, op })
  const previewOk = (payload: any) => payload.op === 'smb.sync' ? { steps: [smbStep], fingerprint: 's1' } : { steps: [volStep], fingerprint: 'v1' }
  calls.length = 0
  const staleShare = await vp.applyVolume(input as any, pv.fingerprint, deps({
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.preview') return previewOk(payload)
      if (payload.op === 'smb.sync') throw Object.assign(new Error('smb.conf changed'), { code: 'ESTALE' })
      return applyOk(payload.op)
    },
  }))
  assert.equal(staleShare.ok, false)
  assert.match(staleShare.error!, /volume and its Place are ready, but sharing failed: smb.conf changed/)
  assert.equal(staleShare.results.length, staleShare.steps.length)
  assert.equal(staleShare.results.at(-1)!.status, 'failed')
  assert.equal(staleShare.reply?.placeId, 'p-new')
  const rowFails = await vp.applyVolume(input as any, pv.fingerprint, deps({ createShare: async () => { throw new Error('Unique constraint') } }))
  assert.equal(rowFails.ok, false)
  assert.match(rowFails.error!, /sharing failed: Unique constraint/)
  assert.ok(calls.includes('resync'), 'Samba is resynced to the stored shares')

  // The volume apply times out: it may still be running, say so.
  await assert.rejects(vp.applyVolume(input as any, pv.fingerprint, deps({
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.preview') return previewOk(payload)
      throw new TimeoutError()
    },
  })), (e: any) => /may still be running/.test(e.message))

  // A refusal from the worker at apply time is an answer, shown as such.
  await assert.rejects(vp.applyVolume(input as any, pv.fingerprint, deps({
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.preview') return previewOk(payload)
      throw Object.assign(new Error('sdf belongs to the system disk'), { code: 'ESYS' })
    },
  })), (e: any) => /system disk/.test(e.message) && !/may still be running/.test(e.message))

  // Stale: CONFLICT.
  await assert.rejects(vp.applyVolume(input as any, 'other', deps()), (e: any) => e.code === 'CONFLICT')
  // Places and shares are for admins.
  await assert.rejects(vp.previewVolume(input as any, deps({ isAdmin: false })), (e: any) => e.code === 'FORBIDDEN')
  // Without a Place there is no share.
  await assert.rejects(vp.previewVolume({ volume: input.volume, share: { smbName: 'x' } } as any, deps()), (e: any) => e.code === 'BAD_REQUEST')
}

// Remove volume (#40): shares off first, then the worker chain, then the Places.
{
  const vr = await import('../services/volume-remove-plan')
  const calls: string[] = []
  const volStep = { kind: 'run', target: '/dev/data/data', summary: 'Delete the logical volume' }
  const smbStep = { kind: 'update', target: '/etc/nasui/samba/smb.conf', summary: 'Update the Samba configuration' }
  const preview = (payload: any) => payload.op === 'smb.sync' ? { steps: [smbStep], fingerprint: 's1' } : { steps: [volStep], fingerprint: 'v1' }
  const deps = (over: Record<string, unknown> = {}): any => ({
    isAdmin: true,
    syncAccess: async () => {},
    smbdInstalled: async () => true,
    shareDefsWithout: async () => [],
    serialize: async (fn: any) => fn(),
    resync: async () => { calls.push('resync') },
    deletePlace: async (id: string) => { calls.push(`place:${id}`) },
    releaseHold: async (mp: string) => { calls.push(`hold:${mp}`) },
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.preview') return preview(payload)
      calls.push(`apply:${payload.op}`)
      return { ok: true, steps: payload.op === 'smb.sync' ? [smbStep] : [volStep], results: [{ status: 'done' }], reply: { freed: ['/dev/sda'] } }
    },
    ...over,
  })
  const target = { uuid: 'fs-1', mountPoint: '/srv/data', name: 'data', places: [{ id: 'p1', name: 'Photos' }], apps: [], shared: true, shareNames: ['photos'] }

  const pv = await vr.previewVolumeRemove(target, deps())
  assert.deepEqual(pv.steps.map(s => s.summary), ['Update the Samba configuration', 'Delete the logical volume', 'Delete the Place "Photos"'])
  const unshared = await vr.previewVolumeRemove({ ...target, shared: false }, deps())
  assert.equal(unshared.steps[0]!.summary, 'Delete the logical volume', 'no Samba part without a share')

  await assert.rejects(vr.previewVolumeRemove({ ...target, apps: ['immich'] }, deps()),
    (e: any) => e.code === 'PRECONDITION_FAILED' && /immich/.test(e.message))

  calls.length = 0
  const ok = await vr.applyVolumeRemove(target, pv.fingerprint, deps())
  assert.equal(ok.ok, true)
  assert.deepEqual(calls, ['apply:smb.sync', 'apply:volume.remove', 'place:p1', 'hold:/srv/data'])
  assert.equal(ok.results.length, ok.steps.length)

  // The chain fails: the Places stay, Samba gets its shares back.
  calls.length = 0
  const failed = await vr.applyVolumeRemove(target, pv.fingerprint, deps({
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.preview') return preview(payload)
      calls.push(`apply:${payload.op}`)
      return payload.op === 'smb.sync'
        ? { ok: true, steps: [smbStep], results: [{ status: 'done' }] }
        : { ok: false, error: 'vgremove failed', steps: [volStep], results: [{ status: 'failed', error: 'vgremove failed' }] }
    },
  }))
  assert.equal(failed.ok, false)
  assert.ok(!calls.some(c => c.startsWith('place:')), 'no Place deleted')
  assert.ok(calls.includes('resync'))
  assert.equal(failed.results.at(-1)!.status, 'not-run')

  // No answer from the host.
  calls.length = 0
  await assert.rejects(vr.applyVolumeRemove(target, pv.fingerprint, deps({
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.preview') return preview(payload)
      if (payload.op === 'smb.sync') return { ok: true, steps: [smbStep], results: [{ status: 'done' }] }
      throw new TimeoutError()
    },
  })), (e: any) => /may still be running/.test(e.message))
  assert.ok(calls.includes('resync'))

  // The Place cannot be deleted after the disks are erased.
  const noPlace = await vr.applyVolumeRemove(target, pv.fingerprint, deps({ deletePlace: async () => { throw new Error('locked') } }))
  assert.equal(noPlace.ok, false)
  assert.match(noPlace.error!, /^The disks are free, but the Place "Photos" could not be deleted: locked/)

  await assert.rejects(vr.applyVolumeRemove(target, 'other', deps()), (e: any) => e.code === 'CONFLICT')

  // Samba is told to let go first: the worker accepts smbd holding the folder.
  const inputs: any[] = []
  await vr.previewVolumeRemove(target, deps({ worker: async (subject: string, payload: any) => { inputs.push(payload); return preview(payload) } }))
  assert.deepEqual(inputs.find(p => p.op === 'volume.remove').input, { uuid: 'fs-1', closeShares: ['photos'] })

  // Like the worker: an apply is only accepted with the input of its preview.
  const seen = new Map<string, string>()
  const strict = deps({
    worker: async (subject: string, payload: any) => {
      const key = JSON.stringify(payload.input)
      if (subject === 'root.plan.preview') { const p = preview(payload); seen.set(p.fingerprint, key); return { ...p, fingerprint: `${p.fingerprint}:${key}` } }
      if (payload.fingerprint !== `${payload.fingerprint.split(':')[0]}:${key}`) throw Object.assign(new Error('stale'), { code: 'ESTALE' })
      return { ok: true, steps: [volStep], results: [{ status: 'done' }] }
    },
  })
  const sp = await vr.previewVolumeRemove(target, strict)
  assert.equal((await vr.applyVolumeRemove(target, sp.fingerprint, strict)).ok, true, 'apply sends the previewed input')

  // A refusal from the worker at apply time is an answer, shown as such.
  await assert.rejects(vr.applyVolumeRemove(target, pv.fingerprint, deps({
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.preview') return preview(payload)
      if (payload.op === 'smb.sync') return { ok: true, steps: [smbStep], results: [{ status: 'done' }] }
      throw Object.assign(new Error('/srv/data is in use by bash; stop them first'), { code: 'EBUSY' })
    },
  })), (e: any) => /in use by bash/.test(e.message) && !/may still be running/.test(e.message))

  // Admins only, checked by the plan itself too.
  await assert.rejects(vr.previewVolumeRemove(target, deps({ isAdmin: false })), (e: any) => e.code === 'FORBIDDEN')

  // The hsi-share roster follows the deleted Places, after the share lock.
  calls.length = 0
  let locked = false
  await vr.applyVolumeRemove(target, pv.fingerprint, deps({
    serialize: async (fn: any) => { locked = true; try { return await fn() } finally { locked = false } },
    syncAccess: async () => { calls.push(locked ? 'access:locked' : 'access') },
  }))
  assert.equal(calls.at(-1), 'access')

  // The volume as the Volumes page knows it.
  const vol = (o: any) => ({ id: 'fs-1', name: 'data', state: 'mounted', mountPoint: '/srv/data', usedBy: { places: [], shares: [], apps: [] }, ...o })
  assert.equal(vr.removeTargetOf(vol({})).uuid, 'fs-1')
  assert.throws(() => vr.removeTargetOf(vol({ id: 'dev:sdf' })), (e: any) => e.code === 'PRECONDITION_FAILED' && /no filesystem UUID/.test(e.message))
  assert.throws(() => vr.removeTargetOf(vol({ state: 'missing' })), (e: any) => e.code === 'PRECONDITION_FAILED')
}

// Expand a volume (#7): what each stack allows.
{
  const { expandOptions } = await import('../services/expand-options')
  const vol = (o: any = {}) => ({ id: 'fs-1', name: 'data', state: 'mounted', fstype: 'ext4', mountPoint: '/srv/data',
    stack: [{ kind: 'filesystem', name: 'data' }, { kind: 'lv', name: 'data/data' }, { kind: 'vg', name: 'data' }, { kind: 'array', name: 'md3' }], ...o })
  const dev = (name: string, size: number, children: any[] = []) => ({ name, size, type: 'disk', children })
  const base = (o: any = {}) => ({
    lvm: { pvs: [{ name: '/dev/md3', vgName: 'data', size: 64e9 }], vgs: [{ name: 'data', free: 0 }], lvs: [{ name: 'data', vgName: 'data', path: '/dev/data/data' }] },
    raids: [{ name: 'md3', level: 'raid5', state: 'active', active: 3, total: 3, members: [{ name: 'sdc', role: 'active' }, { name: 'sdd', role: 'active' }, { name: 'sde', role: 'active' }] }],
    devices: [dev('sdc', 32e9, [{ name: 'md3', size: 64e9, type: 'raid5' }]), dev('sdd', 32e9), dev('sde', 32e9), dev('sdf', 32e9), dev('sdg', 16e9)],
    freeDisks: [{ name: 'sdf', size: 32e9 }, { name: 'sdg', size: 16e9 }],
    expansions: [],
    ...o,
  })
  const modes = (r: any) => r.options.map((o: any) => o.mode)

  // RAID 5: a free disk as large as the members; the small one is left out.
  const r5 = expandOptions(vol() as any, base() as any)
  assert.deepEqual(modes(r5), ['raidAddDisk'])
  assert.deepEqual(r5.options[0]!.disks!.map((d: any) => d.name), ['sdf'])
  assert.equal(r5.options[0].gain, 32e9)

  // Free space in the VG comes first.
  const free = expandOptions(vol() as any, base({ lvm: { ...base().lvm, vgs: [{ name: 'data', free: 10e9 }] } }) as any)
  assert.deepEqual(modes(free), ['vgFree', 'raidAddDisk'])
  assert.equal(free.options[0].gain, 10e9)

  // A degraded array: nothing, with the reason.
  const degraded = expandOptions(vol() as any, base({ raids: [{ ...base().raids[0], active: 2 }] }) as any)
  assert.equal(degraded.options.length, 0)
  assert.match(degraded.reason!, /degraded/)

  // A mirror whose members grew.
  const mirror = expandOptions(vol({ stack: [{ kind: 'filesystem', name: 'data' }, { kind: 'lv', name: 'data/data' }, { kind: 'vg', name: 'data' }, { kind: 'array', name: 'md1' }] }) as any, base({
    lvm: { pvs: [{ name: '/dev/md1', vgName: 'data', size: 30e9 }], vgs: [{ name: 'data', free: 0 }], lvs: [{ name: 'data', vgName: 'data', path: '/dev/data/data' }] },
    raids: [{ name: 'md1', level: 'raid1', state: 'active', active: 2, total: 2, members: [{ name: 'sda', role: 'active' }, { name: 'sdb', role: 'active' }] }],
    devices: [dev('sda', 40e9, [{ name: 'md1', size: 30e9, type: 'raid1' }]), dev('sdb', 40e9)],
    freeDisks: [],
  }) as any)
  assert.deepEqual(modes(mirror), ['mirrorGrow'])
  assert.equal(mirror.options[0].gain, 10e9)

  // Plain disks: add a disk.
  const plain = expandOptions(vol({ stack: [{ kind: 'filesystem', name: 'data' }, { kind: 'lv', name: 'data/data' }, { kind: 'vg', name: 'data' }, { kind: 'disk', name: 'sde' }] }) as any, base({
    lvm: { pvs: [{ name: '/dev/sde', vgName: 'data', size: 32e9 }], vgs: [{ name: 'data', free: 0 }], lvs: [{ name: 'data', vgName: 'data', path: '/dev/data/data' }] },
    raids: [],
  }) as any)
  assert.deepEqual(modes(plain), ['addDisk'])
  assert.deepEqual(plain.options[0]!.disks!.map((d: any) => d.name), ['sdf', 'sdg'])

  // Not on LVM, unsupported filesystem, already expanding.
  assert.match(expandOptions(vol({ stack: [{ kind: 'filesystem', name: 'x' }, { kind: 'disk', name: 'sdf' }] }) as any, base() as any).reason!, /LVM/)
  assert.match(expandOptions(vol({ fstype: 'vfat' }) as any, base() as any).reason!, /not supported/)
  assert.match(expandOptions(vol() as any, base({ expansions: [{ uuid: 'fs-1', phase: 'reshape' }] }) as any).reason!, /under way/)
}

// Expansion alerts: done announces the new size once, failed warns.
{
  const { expansionFindings } = await import('../services/expand-options')
  const out = expansionFindings([
    { uuid: 'fs-1', lv: '/dev/data/data', mountpoint: '/srv/data', phase: 'done', newSize: 96e9 },
    { uuid: 'fs-2', lv: '/dev/b/b', mountpoint: '/srv/b', phase: 'failed', error: 'resize2fs: busy' },
    { uuid: 'fs-3', lv: '/dev/c/c', mountpoint: '/srv/c', phase: 'reshape' },
  ] as any)
  assert.deepEqual(out.found.map(f => [f.target, f.severity]), [['/srv/data', 'info'], ['/srv/b', 'warning']])
  assert.match(out.found[0]!.message, /now has 96\.0 GB/)
  assert.deepEqual(out.ack, ['fs-1'])
  // Once announced, the volume is still checked with nothing found: the alert clears.
  const later = expansionFindings([{ uuid: 'fs-1', lv: '/dev/data/data', mountpoint: '/srv/data', phase: 'done', newSize: 96e9, announced: true }] as any)
  assert.equal(later.found.length, 0)
  assert.deepEqual(later.checked, ['/srv/data'])
  assert.deepEqual(later.ack, [])
}

// Storage descriptions (#37): one warning per volume that differs.
{
  const { descriptionFindings } = await import('../services/storage-descriptions')
  const item = (text: string) => ({ kind: 'x', text })
  const out = descriptionFindings([
    { mountPoint: '/srv/a', file: 'a.yaml', items: [], description: {} },
    { mountPoint: '/srv/b', file: 'b.yaml', items: [item('The fstab entry for /srv/b is missing')], description: {} },
    { mountPoint: '/srv/c', file: 'c.yaml', items: [item('/srv/c is not mounted'), item('x'), item('y')], description: {} },
  ])
  assert.deepEqual(out.checked, ['/srv/a', '/srv/b', '/srv/c'])
  assert.deepEqual(out.found.map(f => [f.target, f.severity]), [['/srv/b', 'warning'], ['/srv/c', 'warning']])
  assert.equal(out.found[0]!.message, '/srv/b differs from its description: The fstab entry for /srv/b is missing')
  assert.equal(out.found[1]!.message, '/srv/c differs from its description: /srv/c is not mounted (and 2 more)')
}

// The worker lists every description: an alert whose description is gone
// (volume removed) clears instead of staying open.
{
  const { descriptionFindings } = await import('../services/storage-descriptions')
  const { checkedTargets } = await import('../services/alert-sampler')
  const out = descriptionFindings([])
  assert.equal(out.authoritative, true)
  // A file that cannot be read and matches no volume is named by its path.
  const broken = descriptionFindings([{ mountPoint: '', file: '/etc/hsi/storage/x.yaml', items: [{ kind: 'unreadable', text: 'cannot be read' }], description: {} }])
  assert.deepEqual(broken.found.map(f => f.target), ['/etc/hsi/storage/x.yaml'])
  assert.match(broken.found[0]!.message, /^\/etc\/hsi\/storage\/x\.yaml differs/)
  assert.deepEqual(checkedTargets(out, [{ target: '/srv/gone' }]), ['/srv/gone'])
  assert.deepEqual(checkedTargets({ found: [], checked: ['/a'] }, [{ target: '/srv/gone' }]), ['/a'])
}
