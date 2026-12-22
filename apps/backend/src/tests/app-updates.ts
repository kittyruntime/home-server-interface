import assert from 'node:assert/strict'
import './setup'

// App updates (#26): an installed App Store app whose catalog image moved on.
{
  const au = await import('../services/app-update')
  assert.deepEqual(au.availableUpdate('louislam/uptime-kuma:1.23.15', 'louislam/uptime-kuma:1.23.16'), { from: '1.23.15', to: '1.23.16', image: 'louislam/uptime-kuma:1.23.16' })
  assert.equal(au.availableUpdate('louislam/uptime-kuma:1.23.16', 'louislam/uptime-kuma:1.23.16'), null)
  assert.equal(au.availableUpdate('louislam/uptime-kuma:2.0.0', 'louislam/uptime-kuma:1.23.16'), null, 'a newer tag set by hand is not downgraded')
  assert.equal(au.availableUpdate('someone/kuma-fork:1.0', 'louislam/uptime-kuma:1.23.16'), null, "another image is the admin's choice")
  assert.deepEqual(au.availableUpdate('adguard/adguardhome:v0.107.52', 'adguard/adguardhome:v0.107.55')?.to, 'v0.107.55')
  assert.ok(au.availableUpdate('corentinth/it-tools:2024.10.22-7ca5933', 'corentinth/it-tools:2025.1.6-aaaaaaa'))
  assert.ok(au.availableUpdate('syncthing/syncthing:1.27', 'syncthing/syncthing:1.27.1'))
  assert.ok(au.availableUpdate('localhost:5000/app:1.0', 'localhost:5000/app:1.1'), 'a registry port is not a tag')
  assert.equal(au.availableUpdate('x/app:1.0-rc', 'x/app:1.0-beta'), null, 'same version, other suffix: not comparable')
  assert.equal(au.availableUpdate('x/app:edge', 'x/app:1.0'), null, 'a tag that is not a version is left alone')
  assert.equal(au.availableUpdate(`x/app@sha256:${'a'.repeat(64)}`, 'x/app:1.0'), null)

  const yaml = 'services:\n  kuma:\n    image: louislam/uptime-kuma:1.23.15\n    labels:\n      hsi.catalog.id: uptime-kuma\n'
  assert.equal(au.replaceImage(yaml, 'louislam/uptime-kuma:1.23.15', 'louislam/uptime-kuma:1.23.16'),
    'services:\n  kuma:\n    image: louislam/uptime-kuma:1.23.16\n    labels:\n      hsi.catalog.id: uptime-kuma\n')
  assert.equal(au.replaceImage('    image: "a/b:1"\n', 'a/b:1', 'a/b:2'), '    image: "a/b:2"\n', 'quotes are kept')
  assert.throws(() => au.replaceImage('services:\n  a:\n    image: a/b:1\n  c:\n    image: a/b:1\n', 'a/b:1', 'a/b:2'), /used by 2 services/)
  assert.throws(() => au.replaceImage(yaml, 'a/b:1', 'a/b:2'), /not found/)

  const ap = await import('../services/app-plan')
  const { generateComposeYaml } = await import('@app/compose')
  const kuma = (image: string) => generateComposeYaml({
    name: 'kuma', image, ports: [], envs: [{ key: 'ADMIN_PASSWORD', value: 'hunter2' }], volumes: [], networkNames: [],
    labels: [{ key: 'hsi.catalog.id', value: 'uptime-kuma' }], capAdd: [], capDrop: [], extraHosts: [],
    restartPolicy: 'unless-stopped', hostname: null, user: null, command: null, cpuLimit: null, memoryLimit: null,
  } as any)
  const stacks: Record<string, string> = { kuma: kuma('louislam/uptime-kuma:1.23.15'), web: 'services:\n  web:\n    image: nginx:1.27\n' }
  const previous: Record<string, string> = {}
  const status: Record<string, string> = { kuma: 'running', web: 'running' }
  const calls: string[] = []
  const effect = (n: string) => async (...args: unknown[]) => { calls.push(`${n}:${String(args[0])}`); return n === 'publishJob' ? 'job-9' : undefined }
  const deps: import('../services/app-plan').AppPlanDeps = {
    stackPath: n => `/opt/containers/${n}/compose.yaml`,
    readStack: async n => stacks[n] ?? null,
    readPrevious: async n => previous[n] ?? null,
    appStatus: async n => status[n] ?? 'unknown',
    findPlace: async () => null, placeAtPath: async () => false,
    catalog: id => (id === 'uptime-kuma' ? { id, name: 'Uptime Kuma', image: 'louislam/uptime-kuma:1.23.16', env: [{ key: 'ADMIN_PASSWORD', secret: true }] } as any : undefined),
    secret: () => 'x',
    effects: {
      writeStack: effect('writeStack') as any, removeStackDir: effect('removeStackDir') as any, mkdirp: effect('mkdirp') as any,
      createPlace: effect('createPlace') as any, validate: effect('validate') as any, publishJob: effect('publishJob') as any,
      writePrevious: effect('writePrevious') as any, removePrevious: effect('removePrevious') as any,
    },
  }

  // Running: the image line changes, the old file is kept, the app is recreated.
  const up = await ap.buildAppPlan('app.update', { name: 'kuma' }, deps)
  assert.deepEqual(up.steps.map(s => s.kind), ['update', 'run'])
  assert.match(up.steps[0]!.diff!, /^- {4}image: louislam\/uptime-kuma:1\.23\.15$/m)
  assert.match(up.steps[0]!.diff!, /^\+ {4}image: louislam\/uptime-kuma:1\.23\.16$/m)
  assert.match(up.steps[0]!.summary, /compose\.yaml\.previous/)
  assert.ok(!JSON.stringify(ap.publicSteps(up)).includes('hunter2'))
  assert.match(up.steps[1]!.summary, /1\.23\.16/)
  assert.equal(up.observed.status, 'running')
  const res = await ap.executeAppPlan(up)
  assert.equal(res.ok, true)
  assert.deepEqual(calls, ['writePrevious:kuma', 'writeStack:kuma', 'validate:kuma', 'publishJob:container.composeUp'])

  // Stopped: only the file changes; the image comes with the next start.
  status.kuma = 'stopped'
  const stopped = await ap.buildAppPlan('app.update', { name: 'kuma' }, deps)
  assert.deepEqual(stopped.steps.map(s => s.kind), ['update'])
  assert.match(stopped.steps[0]!.summary, /when it starts/)
  assert.notEqual(ap.appFingerprint(stopped, { name: 'kuma' }), ap.appFingerprint(up, { name: 'kuma' }), "the app's state is part of the plan")

  // A failed validation puts the file back and drops the kept copy.
  calls.length = 0
  const failing = { ...deps, effects: { ...deps.effects, validate: async () => { throw new Error('invalid compose') } } }
  const bad = await ap.executeAppPlan(await ap.buildAppPlan('app.update', { name: 'kuma' }, failing))
  assert.equal(bad.ok, false)
  assert.deepEqual(calls, ['writePrevious:kuma', 'writeStack:kuma', 'writeStack:kuma', 'removePrevious:kuma'])

  // Nothing to update, or not an App Store app.
  stacks.kuma = kuma('louislam/uptime-kuma:1.23.16')
  await assert.rejects(ap.buildAppPlan('app.update', { name: 'kuma' }, deps), (e: any) => e.code === 'BAD_REQUEST' && /up to date/.test(e.message))
  await assert.rejects(ap.buildAppPlan('app.update', { name: 'web' }, deps), /App Store/)
  await assert.rejects(ap.buildAppPlan('app.update', { name: 'nope' }, deps), /not found/i)

  // Rollback: the kept file comes back, then it is removed.
  await assert.rejects(ap.buildAppPlan('app.rollback', { name: 'kuma' }, deps), (e: any) => e.code === 'NOT_FOUND')
  previous.kuma = kuma('louislam/uptime-kuma:1.23.15')
  status.kuma = 'running'
  const back = await ap.buildAppPlan('app.rollback', { name: 'kuma' }, deps)
  assert.deepEqual(back.steps.map(s => s.kind), ['update', 'run'])
  assert.match(back.steps[0]!.diff!, /^\+ {4}image: louislam\/uptime-kuma:1\.23\.15$/m)
  // Only the image goes back: an edit made after the update is kept.
  stacks.kuma = stacks.kuma!.replace('restart: unless-stopped', 'restart: always')
  const kept = await ap.buildAppPlan('app.rollback', { name: 'kuma' }, deps)
  assert.equal(kept.steps[0]!.diff!.split('\n').filter(l => /^[-+] /.test(l)).length, 2, kept.steps[0]!.diff ?? '')
  // A rollback starts the app whatever its state: a crash-looping update reads as stopped.
  status.kuma = 'stopped'
  const fromStopped = await ap.buildAppPlan('app.rollback', { name: 'kuma' }, deps)
  assert.deepEqual(fromStopped.steps.map(s => s.kind), ['update', 'run'])
  assert.equal(ap.appFingerprint(fromStopped, { name: 'kuma' }), ap.appFingerprint(kept, { name: 'kuma' }), 'a flapping status does not make the rollback stale')
  previous.kuma = stacks.kuma!
  await assert.rejects(ap.buildAppPlan('app.rollback', { name: 'kuma' }, deps), /same image/)
  previous.kuma = kuma('louislam/uptime-kuma:1.23.15')
  calls.length = 0
  assert.equal((await ap.executeAppPlan(back)).ok, true)
  assert.deepEqual(calls, ['writeStack:kuma', 'validate:kuma', 'removePrevious:kuma', 'publishJob:container.composeUp'])
}

// App updates (#26), review minors.
{
  const au = await import('../services/app-update')
  assert.equal(au.availableUpdate('x/app:1.2.3-alpine', 'x/app:1.3.0'), null, 'a variant set by hand is not dropped')
  assert.ok(au.availableUpdate('x/app:1.2.3-alpine', 'x/app:1.3.0-alpine'))
  assert.deepEqual(au.availableUpdate('linuxserver/qbittorrent:5.0.2-ls10', 'linuxserver/qbittorrent:5.0.2-ls11')?.to, '5.0.2-ls11', 'a revision bump')
  assert.equal(au.availableUpdate('linuxserver/qbittorrent:5.0.2-ls11', 'linuxserver/qbittorrent:5.0.2-ls10'), null)
  assert.ok(au.availableUpdate('corentinth/it-tools:2024.10.22-7ca5933', 'corentinth/it-tools:2025.1.6-aaaaaaa'), 'a commit hash is not a variant')
  assert.ok(au.availableUpdate('docker.io/louislam/uptime-kuma:1.23.15', 'louislam/uptime-kuma:1.23.16'), 'docker.io prefix')
  assert.ok(au.availableUpdate('docker.io/library/nginx:1.27', 'nginx:1.28'), 'library prefix')
  assert.equal(au.replaceImage('    image: a/b:1 # pinned\n', 'a/b:1', 'a/b:2'), '    image: a/b:2 # pinned\n', 'a trailing comment is kept')
  assert.equal(au.replaceImage('x:\n\n    image: a/b:1\n', 'a/b:1', 'a/b:2'), 'x:\n\n    image: a/b:2\n')

  const { zAppManifest } = await import('@app/app-catalog')
  const base = { id: 'x', name: 'X', category: 'Utilities', added: '2026-01-01', tagline: 't', description: 'd', image: 'x/x:1' }
  assert.equal(zAppManifest.safeParse({ ...base, changelog: 'javascript:alert(1)' }).success, false)
  assert.equal(zAppManifest.safeParse({ ...base, changelog: 'http://example.com' }).success, false)
  assert.equal(zAppManifest.safeParse({ ...base, changelog: 'https://example.com/releases' }).success, true)
  assert.equal(zAppManifest.safeParse({ ...base, added: '29/10/2026' }).success, false, 'added is a YYYY-MM-DD date')
  assert.equal(zAppManifest.safeParse({ ...base, source: 'http://example.com' }).success, false, 'source links are HTTPS')
  assert.equal(zAppManifest.safeParse({ ...base, license: '<b>GPL</b>' }).success, false)
  assert.equal(zAppManifest.safeParse({ ...base, postInstall: Array(7).fill('step') }).success, false, 'a few first steps, not a manual')

  // A failed update puts back the earlier rollback point, whatever step failed.
  const ap = await import('../services/app-plan')
  const yaml = 'services:\n  kuma:\n    image: louislam/uptime-kuma:1.23.15\n    labels:\n      hsi.catalog.id: uptime-kuma\n'
  for (const failAt of ['writeStack', 'validate']) {
    const files = { stack: yaml, previous: 'OLDER' as string | null }
    let writes = 0
    const deps: any = {
      stackPath: (n: string) => `/opt/containers/${n}/compose.yaml`,
      readStack: async () => files.stack, readPrevious: async () => files.previous, appStatus: async () => 'stopped',
      findPlace: async () => null, placeAtPath: async () => false, secret: () => 'x',
      catalog: (id: string) => (id === 'uptime-kuma' ? { id, image: 'louislam/uptime-kuma:1.23.16', env: [] } : undefined),
      effects: {
        writeStack: async (_n: string, y: string) => { if (failAt === 'writeStack' && writes++ === 0) throw new Error('disk full'); files.stack = y },
        validate: async () => { if (failAt === 'validate') throw new Error('invalid') },
        writePrevious: async (_n: string, y: string) => { files.previous = y },
        removePrevious: async () => { files.previous = null },
        removeStackDir: async () => {}, mkdirp: async () => {}, createPlace: async () => '', publishJob: async () => 'j',
      },
    }
    const r = await ap.executeAppPlan(await ap.buildAppPlan('app.update', { name: 'kuma' }, deps))
    assert.equal(r.ok, false)
    assert.equal(files.stack, yaml, `${failAt}: the file is put back`)
    assert.equal(files.previous, 'OLDER', `${failAt}: the earlier rollback point is put back`)
  }
}
