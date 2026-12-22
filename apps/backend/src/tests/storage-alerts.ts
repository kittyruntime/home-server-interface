import assert from 'node:assert/strict'
import './setup'

const storageAlertsModule = await import('../services/storage-alerts')
const { lvmSnapshotAlerts, maintenanceAlerts, remoteMountAlerts } = storageAlertsModule

function testLvmSnapshotAlerts() {
  const snap = (name: string, usedPct: number, invalid = false) => ({ name, origin: 'vg/data', usedPct, invalid, merging: false })
  const out = lvmSnapshotAlerts([snap('vg/a', 50), snap('vg/b', 85), snap('vg/c', 97), snap('vg/d', 100, true)])
  assert.deepEqual(out.checked, ['lvm-snap:vg/a', 'lvm-snap:vg/b', 'lvm-snap:vg/c', 'lvm-snap:vg/d'])
  assert.equal(out.authoritative, true)
  assert.deepEqual(out.found.map(f => [f.target, f.severity]), [
    ['lvm-snap:vg/b', 'warning'], ['lvm-snap:vg/c', 'critical'], ['lvm-snap:vg/d', 'critical'],
  ])
  assert.match(out.found[2]!.message, /full and invalid/)
  assert.match(out.found[0]!.message, /85% full/)
}
testLvmSnapshotAlerts()

function testMaintenanceAlerts() {
  const out = maintenanceAlerts({
    trim: { results: [{ device: '/srv/data', status: 'failed', message: 'fstrim: not supported' }, { device: 'tank', status: 'passed' }] },
    zfsScrub: { results: [{ device: 'tank', status: 'error', message: 'pool is busy' }, { device: 'tank2', status: 'failed', message: '3 errors found' }] },
    smartLong: { results: [{ device: 'sda', status: 'failed', message: 'read failure' }, { device: 'sdb', status: 'running' }] },
    raidCheck: { results: null },
  })
  assert.equal(out.authoritative, true)
  assert.deepEqual(out.checked, ['trim:/srv/data', 'trim:tank', 'zfsScrub:tank', 'zfsScrub:tank2', 'smartLong:sda', 'smartLong:sdb'])
  assert.deepEqual(out.found.map(f => [f.target, f.severity]), [
    ['trim:/srv/data', 'warning'], ['zfsScrub:tank', 'warning'], ['smartLong:sda', 'critical'],
  ])
  assert.match(out.found[0]!.message, /TRIM of \/srv\/data failed: fstrim: not supported/)
}
testMaintenanceAlerts()

function testRemoteMountAlerts() {
  const out = remoteMountAlerts([
    { kind: 'nfs', server: 'nas2', share: '/export', mountPoint: '/mnt/a', automount: false, mounted: false },
    { kind: 'smb', server: 'nas2', share: 'media', mountPoint: '/mnt/b', automount: false, mounted: true },
    { kind: 'smb', server: 'nas3', share: 'x', mountPoint: '/mnt/c', automount: true, mounted: false },
  ])
  assert.equal(out.authoritative, true)
  assert.deepEqual(out.checked, ['remote:/mnt/a', 'remote:/mnt/b', 'remote:/mnt/c'])
  assert.deepEqual(out.found.map(f => [f.target, f.severity]), [['remote:/mnt/a', 'warning']])
  assert.match(out.found[0]!.message, /nas2:\/export is not mounted on \/mnt\/a/)
}
testRemoteMountAlerts()

function testReplicationAlerts() {
  const { replicationAlerts } = storageAlertsModule
  const rule = (id: string, enabled = true) => ({ id, source: 'tank/media', every: 'daily', enabled, target: { dataset: 'backup/media', host: 'nas2' } })
  const now = Date.parse('2026-12-10T00:00:00Z')
  const out = replicationAlerts([rule('a'), rule('b'), rule('c'), rule('d', false), rule('e')], {
    a: { status: 'error', message: 'connection refused', lastRun: '2026-12-09T23:00:00Z' },
    b: { status: 'ok', lastRun: '2026-12-09T01:00:00Z', lastSuccess: '2026-12-09T01:00:00Z' },
    c: { status: 'ok', lastRun: '2026-12-09T01:00:00Z', lastSuccess: '2026-12-01T01:00:00Z' },
    d: { status: 'error', message: 'x' },
  }, now)
  assert.equal(out.authoritative, true)
  assert.deepEqual(out.found.map(f => f.target), ['replication:a', 'replication:c'])
  assert.match(out.found[0]!.message, /tank\/media to backup\/media on nas2 failed: connection refused/)
}
testReplicationAlerts()
