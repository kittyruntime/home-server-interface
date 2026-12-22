import assert from 'node:assert/strict'
import './setup'

const trpcIndex = await import('../trpc/index')

async function testAuditTargetForPlans() {
  assert.equal(trpcIndex.extractTarget({ op: 'format', input: { device: 'sdb1', fstype: 'ext4' }, fingerprint: 'x' }), 'sdb1')
  assert.equal(trpcIndex.extractTarget({ op: 'umount', input: { mountpoint: '/mnt/data' } }), '/mnt/data')
  assert.equal(trpcIndex.extractTarget({ path: '/a' }), '/a')
  assert.equal(trpcIndex.extractTarget({ op: 'mount.remote', input: { kind: 'smb', mountPoint: '/mnt/s', username: 'u' } }), '/mnt/s', 'a remote share is audited by its folder, not its user')
}

await testAuditTargetForPlans()

const ap = await import('../services/app-plan')

async function testAppPlanEngine() {
  const yaml = 'services:\n  db:\n    environment:\n      DB_PASSWORD: hunter2\n      TZ: Europe/Paris\n  app:\n    environment:\n      - API_TOKEN=abc\n      - LANG=C\n'
  const masked = ap.maskSecrets(yaml)
  assert.ok(!masked.includes('hunter2') && !masked.includes('abc'))
  assert.match(masked, /DB_PASSWORD: ••••••/)
  assert.match(masked, /- API_TOKEN=••••••/)
  assert.match(masked, /TZ: Europe\/Paris/)
  assert.match(masked, /- LANG=C/)

  const diff = ap.unifiedDiff('/opt/containers/x/compose.yaml', 'a\nb\n', 'a\nB\n')
  assert.match(diff, /-b\n\+B\n/)
  assert.equal(ap.unifiedDiff('/f', 'same\n', 'same\n'), '')

  const plan = (content: string) => ({
    op: 'app.save' as const,
    steps: [{ kind: 'update', target: '/opt/containers/x/compose.yaml', summary: 'Update', diff: 'd', run: async () => ({}) }],
    observed: { content },
  })
  const fp = ap.appFingerprint(plan('v1'), { name: 'x', b: 1, a: 2 })
  assert.equal(fp, ap.appFingerprint(plan('v1'), { a: 2, name: 'x', b: 1 }))
  assert.notEqual(fp, ap.appFingerprint(plan('v2'), { name: 'x', b: 1, a: 2 }))

  const order: string[] = []
  const run = await ap.executeAppPlan({
    op: 'app.install',
    steps: [
      { kind: 'create', target: '/d', summary: 'dir', run: async () => { order.push('dir'); return {} } },
      { kind: 'run', target: 'x', summary: 'up', background: true, run: async () => { order.push('up'); return { jobId: 'job-1' } } },
    ],
    observed: {},
  })
  assert.equal(run.ok, true)
  assert.deepEqual(run.results.map(r => r.status), ['done', 'started'])
  assert.equal(run.results[1]!.jobId, 'job-1')
  const failed = await ap.executeAppPlan({
    op: 'app.install',
    steps: [
      { kind: 'create', target: '/d', summary: 'dir', run: async () => { throw new Error('nope') } },
      { kind: 'run', target: 'x', summary: 'up', run: async () => ({}) },
    ],
    observed: {},
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'nope')
  assert.deepEqual(failed.results.map(r => r.status), ['failed', 'not-run'])
}

await testAppPlanEngine()

async function testAppPlanBuilders() {
  const calls: string[] = []
  let building = true
  const effect = (name: string) => async (...args: unknown[]) => {
    if (building) throw new Error(`${name} called while building a plan`)
    calls.push(`${name}:${String(args[0])}`)
    return name === 'createPlace' ? 'place-new' : name === 'publishJob' ? 'job-7' : undefined
  }
  const stacks: Record<string, string> = {
    web: 'services:\n  web:\n    image: nginx:1.27\n',
    // A database in a named volume and a folder in a Place (#26).
    blog: 'services:\n  blog:\n    image: ghost:5\n    volumes: [/mnt/media/blog:/content]\n  db:\n    image: mariadb:11\n    volumes: [db:/var/lib/mysql]\nvolumes:\n  db:\n',
  }
  let secretN = 0
  const manifest = {
    id: 'demo', name: 'Demo', image: 'demo/demo:1.0', webUiPort: 80, restartPolicy: 'unless-stopped',
    ports: [{ container: 80, hostDefault: 8080, protocol: 'tcp' }],
    env: [{ key: 'ADMIN_PASSWORD', secret: true, required: false }, { key: 'TZ', default: 'UTC' }],
    volumes: [{ target: '/data', readOnlyDefault: false }],
  }
  const deps: import('../services/app-plan').AppPlanDeps = {
    stackPath: n => `/opt/containers/${n}/compose.yaml`,
    readStack: async n => stacks[n] ?? null,
    readPrevious: async () => null,
    appStatus: async () => 'running',
    findPlace: async id => id === 'p1' ? { id: 'p1', name: 'Media', path: '/mnt/media' } : null,
    placeAtPath: async path => path === '/mnt/taken',
    catalog: id => (id === 'demo' ? manifest as any : undefined),
    secret: () => `generated-${secretN++}`,
    effects: {
      writeStack: effect('writeStack') as any, removeStackDir: effect('removeStackDir') as any, mkdirp: effect('mkdirp') as any,
      createPlace: effect('createPlace') as any, validate: effect('validate') as any, publishJob: effect('publishJob') as any,
      writePrevious: effect('writePrevious') as any, removePrevious: effect('removePrevious') as any,
    },
  }

  // save (update): masked diff against the current file.
  const upd = await ap.buildAppPlan('app.save', { name: 'web', raw: 'services:\n  web:\n    image: nginx:1.28\n    environment:\n      DB_PASSWORD: s3cret\n' }, deps)
  assert.equal(upd.steps[0]!.kind, 'update')
  assert.equal(upd.steps.length, 1, 'save-only remains the default')
  assert.match(upd.steps[0]!.diff!, /\+ {4}image: nginx:1\.28/)
  assert.ok(!JSON.stringify(ap.publicSteps(upd)).includes('s3cret'))
  await assert.rejects(
    ap.buildAppPlan('app.save', { name: 'web', start: true, raw: 'services:\n  web:\n    image: nginx:1.28\n' }, deps),
    /starting is only supported when creating an app/i,
    'editing and starting must remain a separate explicit apply operation',
  )
  const createAndStart = await ap.buildAppPlan('app.save', {
    name: 'fresh', create: true, start: true,
    raw: 'services:\n  fresh:\n    image: nginx:1.28\n    volumes: [/srv/data:/data]\n',
  }, deps)
  assert.deepEqual(createAndStart.steps.map(s => s.kind), ['create', 'run'])
  assert.deepEqual(createAndStart.steps[1]!.command, ['docker', 'compose', '-f', '/opt/containers/fresh/compose.yaml', 'up', '-d'])
  assert.equal(createAndStart.observed.startContent, 'services:\n  fresh:\n    image: nginx:1.28\n    volumes: [/srv/data:/data]\n')
  assert.notEqual(ap.appFingerprint(createAndStart, { name: 'fresh', create: true, start: true, raw: 'services:\n  fresh:\n    image: nginx:1.28\n    volumes: [/srv/data:/data]\n' }),
    ap.appFingerprint(await ap.buildAppPlan('app.save', { name: 'fresh', create: true, raw: 'services:\n  fresh:\n    image: nginx:1.28\n    volumes: [/srv/data:/data]\n' }, { ...deps, readStack: async () => null }), { name: 'fresh', create: true, raw: 'services:\n  fresh:\n    image: nginx:1.28\n    volumes: [/srv/data:/data]\n' }), 'starting is part of the reviewed plan')
  await assert.rejects(ap.buildAppPlan('app.save', { name: 'web', raw: 'not: [yaml' }, deps))
  await assert.rejects(ap.buildAppPlan('app.save', { name: 'nope', raw: 'services:\n  a:\n    image: x:1\n' }, deps), /not found/i)
  await assert.rejects(ap.buildAppPlan('app.save', { name: 'web', create: true, raw: 'services:\n  a:\n    image: x:1\n' }, deps), /already exists/)

  // apply: one background compose up, validate then publish.
  const apply = await ap.buildAppPlan('app.apply', { name: 'web' }, deps)
  assert.deepEqual(apply.steps[0]!.command, ['docker', 'compose', '-f', '/opt/containers/web/compose.yaml', 'up', '-d'])
  assert.equal(apply.steps[0]!.background, true)
  assert.match(apply.steps[0]!.summary, /nginx:1\.27/)

  // remove: two steps, one job.
  const rm = await ap.buildAppPlan('app.remove', { name: 'web' }, deps)
  assert.deepEqual(rm.steps.map(s => s.kind), ['run', 'delete'])
  assert.equal(rm.steps[1]!.destructive, true)

  // remove keeps the data by default and says where it stays; deleteData
  // deletes the Docker volumes, never the folders in Places (#26).
  const keep = await ap.buildAppPlan('app.remove', { name: 'blog' }, deps)
  assert.deepEqual(keep.steps.map(s => s.kind), ['run', 'delete', 'info', 'info'])
  assert.ok(!keep.steps[0]!.command!.includes('--volumes'))
  assert.match(keep.steps[2]!.summary, /Keep its Docker volumes blog_db/)
  assert.match(keep.steps[3]!.summary, /Keep its folders \/mnt\/media\/blog/)
  const wipe = await ap.buildAppPlan('app.remove', { name: 'blog', deleteData: true }, deps)
  assert.deepEqual(wipe.steps.map(s => s.kind), ['run', 'delete', 'delete', 'info'])
  assert.deepEqual(wipe.steps[0]!.command!.slice(-2), ['down', '--volumes'])
  assert.equal(wipe.steps[2]!.destructive, true)
  assert.match(wipe.steps[2]!.summary, /blog_db/)
  assert.notEqual(ap.appFingerprint(keep, { name: 'blog' }), ap.appFingerprint(wipe, { name: 'blog', deleteData: true }), 'the choice changes the plan')

  // install: new Place, compose file with a generated secret (masked), up.
  const inst = { id: 'demo', name: 'demo1', ports: [], env: [], volumes: [{ target: '/data', source: { kind: 'newPlace', name: 'Demo data', path: '/srv/demo' } }] }
  const p1 = await ap.buildAppPlan('app.install', inst, deps)
  const p2 = await ap.buildAppPlan('app.install', inst, deps)
  assert.deepEqual(p1.steps.map(s => s.kind), ['create', 'create', 'create', 'run'])
  assert.ok(!JSON.stringify(ap.publicSteps(p1)).includes('generated-'))
  assert.equal(ap.appFingerprint(p1, inst), ap.appFingerprint(p2, inst), 'a random secret must not make the plan stale')
  // Not started on request: the compose file is written, nothing runs it.
  const idle = await ap.buildAppPlan('app.install', { ...inst, name: 'demo4', start: false }, deps)
  assert.deepEqual(idle.steps.map(s => s.kind), ['create', 'create', 'create'])
  await assert.rejects(ap.buildAppPlan('app.install', { ...inst, volumes: [{ target: '/data', source: { kind: 'newPlace', name: 'x', path: '/mnt/taken' } }] }, deps), /Place already exists/)

  // The address the web port is reached at, behind the user's proxy (#26):
  // recorded in x-hsi for the Open link, without changing the published port.
  const addressed = await ap.buildAppPlan('app.install', { ...inst, name: 'demo2', ports: [{ container: 80, host: 8081, domain: 'Demo.Example.com', tls: true }] }, deps)
  const file = addressed.steps.find(s => s.target.endsWith('demo2/compose.yaml'))!.diff!
  assert.match(file, /8081:80/)
  assert.match(file, /domain: demo\.example\.com/)
  assert.match(file, /tls: true/)
  await assert.rejects(ap.buildAppPlan('app.install', { ...inst, name: 'demo3', ports: [{ container: 80, host: 8081, domain: 'https://x.com/' }] }, deps), /host name/)

  building = false
  const res = await ap.executeAppPlan(p1)
  assert.equal(res.ok, true)
  assert.deepEqual(calls, ['mkdirp:/srv/demo', 'createPlace:Demo data', 'writeStack:demo1', 'validate:demo1', 'publishJob:container.composeUp'])
  assert.equal(res.results[3]!.jobId, 'job-7')

  // A failed validation removes the stack directory; the Place stays.
  calls.length = 0
  deps.effects.validate = async () => { throw new Error('invalid compose') }
  const p3 = await ap.buildAppPlan('app.install', { ...inst, name: 'demo2' }, { ...deps, effects: { ...deps.effects } })
  const failed = await ap.executeAppPlan(p3)
  assert.equal(failed.ok, false)
  assert.ok(calls.includes('removeStackDir:demo2') && calls.includes('createPlace:Demo data'))

  // A create-and-start saves first. A validation failure reports failure but
  // leaves the durable Compose file in place for editing or retry.
  calls.length = 0
  let savedStartConfig = false
  deps.effects.writeStack = async name => { calls.push(`writeStack:${name}`); savedStartConfig = true }
  deps.effects.validate = async name => { calls.push(`validate:${name}`); assert.equal(savedStartConfig, true) }
  deps.effects.publishJob = async () => { calls.push('publishJob'); return 'job-start' }
  const fresh = await ap.buildAppPlan('app.save', { name: 'fresh', create: true, start: true, raw: 'services:\n  fresh:\n    image: nginx:1.28\n' }, deps)
  const started = await ap.executeAppPlan(fresh)
  assert.equal(started.ok, true)
  assert.equal(started.results[1]!.jobId, 'job-start')
  assert.deepEqual(calls, ['writeStack:fresh', 'validate:fresh', 'publishJob'])

  calls.length = 0
  deps.effects.validate = async () => { throw new Error('compose rejected') }
  const validateFailure = await ap.executeAppPlan(fresh)
  assert.equal(validateFailure.ok, false)
  assert.equal(savedStartConfig, true, 'failed start validation must keep the saved configuration')
  assert.deepEqual(calls, ['writeStack:fresh'])
}

await testAppPlanBuilders()

// Review fixes (#36 apps): masking must cover values spanning several lines,
// flag a changed secret in a diff, and honour the manifest's secret keys.
{
  const ap = await import('../services/app-plan')
  const folded = 'services:\n  web:\n    environment:\n      DB_PASSWORD: correct horse\n        battery staple\n      API_KEY: |-\n        line1\n        line2\n      TZ: Europe/Paris\n'
  const m = ap.maskSecrets(folded)
  for (const leak of ['battery', 'line1', 'line2', 'correct']) assert.ok(!m.includes(leak), `continuation lines must be masked: ${leak}`)
  assert.ok(m.includes('TZ: Europe/Paris'), 'non-secret values stay visible')
  assert.ok(!ap.maskSecrets('      "DB_PASSWORD": hunter2\n').includes('hunter2'), 'quoted keys are masked')

  const before = 'services:\n  web:\n    environment:\n      DB_PASSWORD: old\n'
  const after  = 'services:\n  web:\n    environment:\n      DB_PASSWORD: new\n'
  const d = ap.maskedDiff('/x/compose.yaml', before, after)
  assert.ok(d.includes('(changed)') && !d.includes('new') && !d.includes('old'), `a changed secret must show as changed, masked: ${d}`)
  assert.equal(ap.maskedDiff('/x/compose.yaml', before, before), '', 'an unchanged file has no diff')

  assert.ok(!ap.maskSecrets('      APP_SALT: s3cr3t\n', ['APP_SALT']).includes('s3cr3t'), 'manifest secret keys are masked')
  const { readFileSync: readFixture } = await import('node:fs')
  const { zAppManifest: zManifest } = await import('@app/app-catalog')
  const { icon: _icon, ...fixture } = JSON.parse(readFixture(new URL('./fixtures/catalog-app.json', import.meta.url), 'utf8'))
  const mf = zManifest.parse(fixture)
  for (const e of mf.env) if (e.secret) {
    assert.ok(!ap.maskSecrets(`      ${e.key}: v4lue\n`, ap.manifestSecretKeys(mf)).includes('v4lue'), `${mf.id}: ${e.key} must be masked`)
  }
}

// The audit entry of apps.plan/apply must not carry the secrets of a raw
// compose file (form env entries are redacted by the audit middleware).
{
  const ap = await import('../services/app-plan')
  const masked = ap.appAuditInput({ op: 'app.save', input: { name: 'web', raw: 'services:\n  web:\n    environment:\n      DB_PASSWORD: hunter2\n' }, fingerprint: 'f' }) as any
  assert.ok(!JSON.stringify(masked).includes('hunter2'), 'raw compose secrets must be masked in the audit input')
  assert.equal(masked.input.name, 'web')
  assert.equal(masked.fingerprint, 'f')
}
