import assert from 'node:assert/strict'
import './setup'

async function testVmPlanInputs() {
  const { checkPlanInput } = await import('../trpc/routers/storage')
  const ok = { name: 'apps', iso: '/srv/iso/debian.iso', cpus: 2, memoryMiB: 2048, diskGiB: 20, mountPoint: '/srv/data', desktop: false, network: 'local', internal: false }
  assert.equal(checkPlanInput('vm.create', ok).success, true)
  for (const bad of [{ name: 'a b' }, { memoryMiB: 256 }, { network: 'wifi' }, { iso: 'debian.iso' }, { cpus: 0 }])
    assert.equal(checkPlanInput('vm.create', { ...ok, ...bad }).success, false, JSON.stringify(bad))
  assert.equal(checkPlanInput('vm.start', { name: 'apps' }).success, true)
  assert.equal(checkPlanInput('vm.remove', { name: 'apps', deleteDisk: true }).success, true)
  assert.equal(checkPlanInput('vm.network', { name: 'apps', internal: 'yes' }).success, false)
  assert.equal(checkPlanInput('vm.update', { name: 'apps', cpus: 4, memoryMiB: 4096, disk: { target: 'vda', gib: 40 }, iso: '' }).success, true)
  for (const bad of [{ cpus: 0 }, { memoryMiB: 100 }, { disk: { target: '/dev/sda', gib: 40 } }, { disk: { target: 'vda', gib: 1.5 } }, { iso: 'debian.iso' }])
    assert.equal(checkPlanInput('vm.update', { name: 'apps', ...bad }).success, false, JSON.stringify(bad))
  assert.equal(checkPlanInput('network.bridge', { device: 'eth0' }).success, true)
  assert.equal(checkPlanInput('network.bridge', { device: 'eth0; rm' }).success, false)
}
await testVmPlanInputs()

async function testVmOpsAdminOnly() {
  const { storageRouter } = await import('../trpc/routers/storage')
  const member = storageRouter.createCaller({ user: { userId: 'm', isAdmin: false, capabilities: ['storage'] }, prisma: { auditLog: { create: async () => ({}) } }, req: { ip: '127.0.0.1', headers: {} } } as any)
  for (const op of ['vm.start', 'vm.create', 'vm.remove', 'vm.update', 'network.bridge'] as const) {
    await assert.rejects(() => member.plan({ op, input: {} }), (e: any) => e.code === 'FORBIDDEN', op)
    await assert.rejects(() => member.execute({ op, input: {}, fingerprint: 'f' }), (e: any) => e.code === 'FORBIDDEN', op)
  }
}
await testVmOpsAdminOnly()

async function testVmConsoleTicket() {
  const vc = await import('../services/vm-console')
  const t0 = 1_000_000
  const a = vc.issueTicket('a', 'u1', t0)
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.deepEqual(vc.takeTicket(a, t0 + 1000), { name: 'a', userId: 'u1' })
  assert.equal(vc.takeTicket(a, t0 + 2000), null, 'a ticket works once')
  const late = vc.issueTicket('b', 'u1', t0)
  assert.equal(vc.takeTicket(late, t0 + 31_000), null, 'a ticket lasts 30 s')
  assert.equal(vc.takeTicket('nope', t0), null)
}
await testVmConsoleTicket()

async function testVmEvents() {
  const ve = await import('../services/vm-events')
  const at = new Date('2026-12-03T10:00:00Z')
  const crashed = ve.vmNotice('events.vm.crashed', { name: 'apps' }, at)
  assert.equal(crashed?.severity, 'warning')
  assert.equal(crashed?.source, 'vm')
  assert.equal(crashed?.target, 'apps')
  assert.equal(crashed?.message, 'VM apps stopped unexpectedly')
  assert.equal(ve.vmNotice('events.vm.started', { name: 'apps' }, at)?.severity, 'info')
  assert.equal(ve.vmNotice('events.vm.started', { name: 'apps' }, at)?.message, 'VM apps started')
  assert.equal(ve.vmNotice('events.vm.stopped', { name: 'apps' }, at)?.message, 'VM apps stopped')
  assert.equal(ve.vmNotice('events.vm.other', { name: 'apps' }, at), null)
  assert.equal(ve.vmNotice('events.vm.started', {}, at), null)
}
await testVmEvents()
