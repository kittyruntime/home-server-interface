import assert from 'node:assert/strict'
import './setup'

const { mkdtemp, rm } = await import('node:fs/promises')
const { join } = await import('node:path')
const { tmpdir } = await import('node:os')

async function testTelemetryChannelOptOutAndPayload() {
  const { telemetryChannel, getTelemetryStatus, setTelemetryEnabled, firstHeartbeatDelay, telemetryDisabledByEnv, isTestBuild, HEARTBEAT_MS } = await import('../services/telemetry')
  // Test runs never report: CI runners, and the builds the VM tests install.
  assert.equal(telemetryDisabledByEnv({ CI: 'true' }), true, 'CI runner')
  assert.equal(telemetryDisabledByEnv({ CI: 'false' }), false)
  assert.equal(telemetryDisabledByEnv({}), false)
  assert.equal(isTestBuild('v1.99.15-vmtest.304'), true)
  assert.equal(isTestBuild('v1.72.0-rc.1'), false)
  assert.equal(isTestBuild('v1.100.1'), false)
  assert.equal(isTestBuild('v0.0.0'), true, 'a development build is not an installation')
  assert.equal(HEARTBEAT_MS, 6 * 60 * 60 * 1000, 'a heartbeat every 6 hours')
  const prod = { NODE_ENV: 'production' }
  assert.equal(telemetryChannel('v1.71.0', prod), 'stable')
  assert.equal(telemetryChannel('v1.72.0-rc.1', prod), 'beta')
  assert.equal(telemetryChannel('v1.71.0', {}), 'dev', 'not production')
  assert.equal(telemetryChannel('v0.0.0', prod), 'dev', 'source checkout without a version')
  assert.equal(telemetryChannel('v1.71.0', { ...prod, HSI_TELEMETRY_CHANNEL: 'Beta' }), 'beta')
  assert.equal(telemetryChannel('v1.71.0', { HSI_TELEMETRY_CHANNEL: 'stable' }), 'stable')
  assert.equal(telemetryChannel('v1.71.0', { ...prod, HSI_TELEMETRY_CHANNEL: 'nightly' }), 'stable', 'unknown override ignored')

  const dir = await mkdtemp(join(tmpdir(), 'hsi-telemetry-test-'))
  try {
    const { collectUsage } = await import('../services/telemetry-usage')
    const usage = () => collectUsage({ worker: async () => { throw new Error('no worker') }, command: async () => '', composeFiles: async () => [], catalogIds: () => [], counts: async () => ({ users: 1, places: 0, twoFactor: 0, locales: [], alerts: [] }), kernelRelease: () => '6.8.0' })
    const on = await getTelemetryStatus(dir, prod, usage)
    assert.equal(on.enabled, true)
    assert.equal(on.payload.schema_version, 3)
    assert.equal(on.payload.channel, 'stable')
    assert.match(on.payload.installation_id, /^[0-9a-f-]{36}$/)
    assert.deepEqual(Object.keys(on.payload).sort(), ['catalog_apps', 'channel', 'features', 'hsi', 'installation_id', 'locales', 'reliability', 'schema_version', 'system', 'usage'])
    assert.equal(on.payload.system.kernel, '6.8')
    assert.equal((await getTelemetryStatus(dir, prod, usage)).payload.installation_id, on.payload.installation_id, 'stable id')

    await setTelemetryEnabled(false, dir)
    assert.deepEqual([(await getTelemetryStatus(dir, prod, usage)).enabled, (await getTelemetryStatus(dir, prod, usage)).disabledBy], [false, 'settings'])
    await setTelemetryEnabled(true, dir)
    const envOff = await getTelemetryStatus(dir, { ...prod, HSI_TELEMETRY_ENABLED: 'false' }, usage)
    assert.deepEqual([envOff.enabled, envOff.disabledBy], [false, 'environment'], 'the environment wins over Settings')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  assert.equal(firstHeartbeatDelay(() => 0), 0)
  assert.ok(firstHeartbeatDelay(() => 0.999) < 60 * 60 * 1000)
}
await testTelemetryChannelOptOutAndPayload()

// The usage part of the heartbeat: fixed values and ranges only, null when
// HSI cannot read it, catalog ids only from the public catalog.
async function testTelemetryUsage() {
  const { bucket, virtualizationFrom, kernelFrom, catalogIdsFrom, lastUpdateFrom, collectUsage } = await import('../services/telemetry-usage')
  assert.deepEqual([0, 1, 2, 5, 6, 20, 21, 500].map(bucket), ['0', '1', '2-5', '2-5', '6-20', '6-20', '21+', '21+'])
  assert.equal(virtualizationFrom('kvm\n'), 'kvm')
  assert.equal(virtualizationFrom('my-own-hypervisor'), 'other')
  assert.equal(virtualizationFrom(null), null)
  assert.equal(kernelFrom('6.17.0-41-generic'), '6.17')
  assert.equal(kernelFrom('weird'), null)
  const compose = ['labels:\n  - hsi.catalog.id=jellyfin\n', 'labels:\n  hsi.catalog.id: "my-private-thing"\n', 'labels:\n  hsi.catalog.id: it-tools\n', 'labels:\n  hsi.catalog.id: heimdall/secret\n']
  assert.deepEqual(catalogIdsFrom(compose, new Set(['jellyfin', 'it-tools', 'heimdall'])), ['it-tools', 'jellyfin'], 'ids outside the catalog never leave')
  assert.deepEqual(['success', 'rolled-back', 'rollback-failed', null].map(lastUpdateFrom), ['success', 'rolled_back', 'failed', 'none'])

  const counts = async () => ({ users: 3, places: 1, twoFactor: 0, locales: ['fr', 'fr', 'xx'], alerts: [{ source: 'storage.raid', count: 2 }, { source: 'Bad Source!', count: 1 }] })
  const replies: Record<string, unknown> = {
    'root.tls.status': { mode: 'local', standardPorts: true },
    'root.proxy.status': { enabled: true, routes: [{ domain: 'leakmarker-domain' }] },
    'root.firewall.status': { config: { enabled: false } },
    'root.docker.status': { installed: true, running: true },
    'root.vm.list': { vms: [] },
    'root.zfs.list': { pools: [{ name: 'tank' }] },
    'root.sys.blockdevices': { raids: [] },
    'root.sys.lvm.info': { lvs: [{}] },
    'root.volume.luks': { volumes: [] },
    'root.sharing.service': { active: true },
    'root.sharing.sftp': { active: false },
    'root.backup.status': { plans: [{}, {}] },
    'root.update.status': { last: { status: 'rolled-back' } },
  }
  const u = await collectUsage({
    worker: async <T>(subject: string) => { if (!(subject in replies)) throw new Error('no'); return replies[subject] as T },
    command: async file => file === 'systemctl' ? '4\n' : 'kvm\n',
    composeFiles: async () => compose,
    catalogIds: () => ['jellyfin'],
    counts,
    kernelRelease: () => '6.8.0-1-amd64',
  })
  assert.deepEqual(u.features, { https: 'local', standard_ports: true, proxy: true, firewall: false, docker: true, vms: false, zfs: true, raid: false, lvm: true, luks: false, smb: true, sftp: false, two_factor: false })
  assert.deepEqual(u.usage, { users: '2-5', places: '1', apps: '2-5', backup_plans: '2-5' })
  assert.deepEqual(u.catalog_apps, ['jellyfin'])
  assert.deepEqual(u.reliability, { last_update: 'rolled_back', worker_restarts: '2-5', alerts: { 'storage.raid': '2-5' } })
  assert.deepEqual(u.locales, ['fr'])
  assert.deepEqual(u.environment, { kernel: '6.8', virtualization: 'kvm' })
  assert.ok(!JSON.stringify(u).includes('leakmarker'), 'no domain leaves')

  // The worker down: unknown, not false.
  const down = await collectUsage({
    worker: async () => { throw new Error('no responders') },
    command: async () => { throw Object.assign(new Error('x'), { stdout: '' }) },
    composeFiles: async () => { throw new Error('no dir') },
    catalogIds: () => [],
    counts,
    kernelRelease: () => '6.8.0',
  })
  assert.equal(down.features.proxy, null)
  assert.equal(down.features.two_factor, false)
  assert.equal(down.usage.apps, null)
  assert.deepEqual([down.reliability.last_update, down.reliability.worker_restarts, down.environment.virtualization], [null, null, null])
}
await testTelemetryUsage()

// The identifier is made once: it survives restarts and concurrent first reads,
// and a damaged file does not silence the server for good.
{
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { getInstallationId } = await import('../services/telemetry')
  const dir = await mkdtemp(join(tmpdir(), 'hsi-telemetry-id-'))
  const file = join(dir, 'telemetry-installation-id')
  try {
    const ids = await Promise.all(Array.from({ length: 8 }, () => getInstallationId(dir)))
    assert.equal(new Set(ids).size, 1, 'first reads made together agree')
    assert.equal(await getInstallationId(dir), ids[0])
    for (const damaged of ['', '\n', 'not-an-id']) {
      await writeFile(file, damaged)
      const id = await getInstallationId(dir)
      assert.match(id, /^[0-9a-f-]{36}$/)
      assert.equal((await readFile(file, 'utf8')).trim(), id)
      assert.equal(await getInstallationId(dir), id)
    }
    assert.deepEqual(await readdir(dir), ['telemetry-installation-id'], 'nothing left behind')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
