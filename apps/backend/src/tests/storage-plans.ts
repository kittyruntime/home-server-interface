import assert from 'node:assert/strict'
import './setup'

const vg = await import('../services/volume-guard')

async function testVolumeGuard() {
  assert.equal(vg.pathUnder('/mnt/data/x', '/mnt/data'), true)
  assert.equal(vg.pathUnder('/mnt/data', '/mnt/data'), true)
  assert.equal(vg.pathUnder('/mnt/data2/x', '/mnt/data'), false)

  const holds = [{ mountPoint: '/mnt/data', status: 'blocked', reason: 'missing' }, { mountPoint: '/mnt/data/sub', status: 'back', reason: 'missing' }]
  assert.equal(vg.holdFor(holds, '/mnt/data/sub/f')?.mountPoint, '/mnt/data/sub')
  assert.equal(vg.holdFor(holds, '/mnt/data2/f'), null)
  assert.equal(vg.holdMessage(holds[0]!), 'Volume /mnt/data is missing; resume it in Storage first')
  assert.equal(vg.holdMessage(holds[1]!), 'Volume /mnt/data/sub is waiting for confirmation; resume it in Storage first')

  const plan = vg.planHolds(
    [{ mountPoint: '/a', state: 'missing' }, { mountPoint: '/b', state: 'ok' }, { mountPoint: '/c', state: 'readonly' }, { mountPoint: '/d', state: 'ok' }],
    [{ mountPoint: '/b', status: 'blocked', reason: 'missing' }, { mountPoint: '/c', status: 'back', reason: 'missing' }, { mountPoint: '/d', status: 'back', reason: 'wrong' }],
  )
  assert.deepEqual(plan.create, [{ mountPoint: '/a', reason: 'missing' }])
  assert.deepEqual(plan.back, ['/b'])
  assert.deepEqual(plan.reblock, [{ mountPoint: '/c', reason: 'readonly' }])
  // A hold whose volume is no longer an HSI volume (fstab entry removed) is released.
  assert.deepEqual(vg.planHolds([{ mountPoint: '/a', state: 'ok' }], [{ mountPoint: '/gone', status: 'blocked', reason: 'missing' }]).release, ['/gone'])
  // Unmounted on purpose: blocked (nothing may write there) but no alert.
  assert.deepEqual(vg.planHolds([{ mountPoint: '/u', state: 'unmounted' }], []).create, [{ mountPoint: '/u', reason: 'unmounted' }])

  assert.deepEqual(vg.appsUnder([{ name: 'web', sources: ['/mnt/data/www'], running: true }, { name: 'db', sources: ['/srv/db'], running: true }, { name: 'x', sources: ['/mnt/data2/y'], running: true }], '/mnt/data'), ['web'])
  // Only apps that are running are recorded: Resume must not start an app the admin had stopped.
  assert.deepEqual(vg.appsUnder([{ name: 'on', sources: ['/mnt/data/a'], running: true }, { name: 'off', sources: ['/mnt/data/b'], running: false }], '/mnt/data'), ['on'])

  const f = vg.volumeFindings([{ mountPoint: '/a', state: 'missing' }, { mountPoint: '/b', state: 'readonly' }, { mountPoint: '/c', state: 'ok' }, { mountPoint: '/d', state: 'wrong' }])
  assert.deepEqual(f.checked, ['/a', '/b', '/c', '/d'])
  assert.deepEqual(f.found.map(x => [x.target, x.severity]), [['/a', 'critical'], ['/b', 'warning'], ['/d', 'critical']])
  const g = vg.volumeFindings([{ mountPoint: '/u', state: 'unmounted' }], ['/gone'])
  assert.deepEqual(g.found, [])
  assert.deepEqual(g.checked.sort(), ['/gone', '/u']) // an orphaned alert is checked, so it clears
}

await testVolumeGuard()

const sp = await import('../services/storage-plan')

async function testStoragePlanAudit() {
  assert.ok(sp.PLAN_OPS.includes('format') && sp.PLAN_OPS.includes('raid.stop') && sp.PLAN_OPS.includes('storage.reapply') && sp.PLAN_OPS.includes('storage.accept') && sp.PLAN_OPS.includes('system.identity') && sp.PLAN_OPS.includes('network.ipv4') && sp.PLAN_OPS.length === 90 && sp.PLAN_OPS.includes('firewall.apply') && sp.PLAN_OPS.includes('volume.userquota') && sp.PLAN_OPS.includes('volume.unlock') && sp.PLAN_OPS.includes('zfs.key.load') && sp.PLAN_OPS.includes('zfs.userquota') && sp.PLAN_OPS.includes('disk.spindown') && sp.PLAN_OPS.includes('zfs.replication.save') && sp.PLAN_OPS.includes('mount.remote.remove') && sp.PLAN_OPS.includes('zfs.zvol.destroy') && sp.PLAN_OPS.includes('lvm.snapshot.rollback'))
  // Every setting of the firewall page must get through the schema to the worker.
  const { checkPlanInput } = await import('../trpc/routers/storage')
  const fw = { enabled: true, hsiFrom: 'any', sshFrom: 'lan', appsFrom: 'any', blockApps: true, rules: [] }
  const checked = checkPlanInput('firewall.apply', fw)
  assert.ok(checked.success)
  assert.deepEqual(checked.data, fw)
  const meta = sp.planAuditMeta('format',
    [{ kind: 'run', target: '/dev/sdb1', summary: 'Create ext4', command: ['mkfs.ext4', '-F', '/dev/sdb1'], destructive: true },
      { kind: 'update', target: '/etc/mdadm/mdadm.conf', summary: 'Add ARRAY', diff: '+ARRAY' }],
    [{ status: 'done' }, { status: 'failed', error: 'boom' }])
  assert.deepEqual(meta, {
    op: 'format',
    steps: [
      { kind: 'run', target: '/dev/sdb1', summary: 'Create ext4', command: 'mkfs.ext4 -F /dev/sdb1', destructive: true, status: 'done' },
      { kind: 'update', target: '/etc/mdadm/mdadm.conf', summary: 'Add ARRAY', diff: '+ARRAY', status: 'failed', error: 'boom' },
    ],
  })
}

await testStoragePlanAudit()
