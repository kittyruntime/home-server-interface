import assert from 'node:assert/strict'
import './setup'

async function testRemovableEvents() {
  const re = await import('../services/removable-events')
  const at = new Date('2026-12-03T10:00:00Z')
  const added = re.removableNotice('events.removable.added', { drive: 'sdb', model: 'DataTraveler 3.0', labels: ['KINGSTON'] }, at)
  assert.equal(added?.type, 'device.attached')
  assert.equal(added?.severity, 'info')
  assert.equal(added?.source, 'storage.usb')
  assert.equal(added?.target, 'sdb')
  assert.equal(added?.message, 'USB drive KINGSTON plugged in')
  assert.equal(added?.time, at.toISOString())
  assert.equal(re.removableNotice('events.removable.mounted', { drive: 'sdb', model: 'X', labels: [], mountpoints: ['/media/hsi/sdb1'] }, at)?.message,
    'USB drive X mounted on /media/hsi/sdb1')
  assert.equal(re.removableNotice('events.removable.removed', { drive: 'sdb', model: '', labels: [] }, at)?.message, 'USB drive sdb unplugged')
  assert.equal(re.removableNotice('events.removable.other', { drive: 'sdb', model: '', labels: [] }, at), null)
  assert.equal(re.removableNotice('events.removable.added', { nope: 1 }, at), null, 'a malformed event is dropped')

  const sp = await import('../services/storage-plan')
  for (const op of ['removable.mount', 'removable.eject']) assert.ok((sp.PLAN_OPS as readonly string[]).includes(op), op)
}
await testRemovableEvents()
