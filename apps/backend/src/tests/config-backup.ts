import assert from 'node:assert/strict'
import './setup'

const { join } = await import('node:path')
const { tmpdir } = await import('node:os')
const { rm } = await import('node:fs/promises')

// Configuration backup v2 (#1): envelope, preview, conflicts, apply, v1.
{
  const { encryptToFile, decryptToFile, MAGIC_V1, MAGIC_V2 } = await import('../services/config-backup')
  const { previewConfigRestore, applyConfigRestore, sweepRestores } = await import('../services/config-restore')
  const { compareVersions } = await import('../utils/version')
  const { writeFile, readFile, mkdtemp: mkd, mkdir } = await import('node:fs/promises')
  const work = await mkd(join(tmpdir(), 'hsi-backup-test-'))
  const password = 'a-long-test-password-123'

  assert.ok(compareVersions('1.65.0', 'v1.64.2') > 0 && compareVersions('v1.64.2', '1.64.2') === 0 && compareVersions('1.9.0', '1.10.0') < 0)

  // Envelope: the magic tells the format.
  const plain = join(work, 'plain.tar')
  await writeFile(plain, Buffer.alloc(300, 7))
  await encryptToFile(plain, join(work, 'v2.hsibak'), password, MAGIC_V2)
  await encryptToFile(plain, join(work, 'v1.hsibak'), password, MAGIC_V1)
  assert.equal(await decryptToFile(join(work, 'v2.hsibak'), password, join(work, 'out2')), 2)
  assert.equal(await decryptToFile(join(work, 'v1.hsibak'), password, join(work, 'out1')), 1)
  assert.deepEqual(await readFile(join(work, 'out2')), await readFile(plain))
  await assert.rejects(decryptToFile(join(work, 'v2.hsibak'), 'wrong-password-xxxxxx', join(work, 'out3')), /password/)

  // A fake worker: unpack writes the database and secrets, check answers what the test sets.
  let check = { conflicts: [] as unknown[], apps: [{ name: 'kuma', state: 'new' }], volumes: [{ mountPoint: '/srv/data', disksPresent: 0, disksMissing: 2 }] }
  let manifestVersion = '1.64.0'
  const calls: string[] = []
  let now = 1_000_000
  const swapped: string[] = []
  const deps = {
    stagingRoot: async () => { const d = join(work, 'staging'); await mkdir(d, { recursive: true }); return d },
    worker: async (subject: string, payload: Record<string, unknown>) => {
      calls.push(subject)
      if (subject === 'root.config.unpack') {
        const dest = String(payload.dest)
        await mkdir(dest, { recursive: true })
        await writeFile(join(dest, 'database.db'), 'db')
        await writeFile(join(dest, 'secrets.json'), JSON.stringify({ HSI_SECRETS_KEY: 'c'.repeat(64) }))
        return { format: 2, hsiVersion: manifestVersion, createdAt: '2026-10-06T10:00:00Z', hostname: 'HSI', items: [] }
      }
      if (subject === 'root.config.check') return check
      return {}
    },
    validateDb: async () => {},
    countRestored: async () => ({ users: 2, groups: 1, places: 3, shares: 1, connectors: 1, placePaths: ['/srv/data/photos'] }),
    pathExists: async () => false,
    currentVersion: () => '1.65.0',
    currentSecretsKey: () => 'd'.repeat(64),
    envPath: () => '/opt/hsi/.env',
    swapDatabase: async (file: string) => { swapped.push(file) },
    now: () => now,
  }
  const p = await previewConfigRestore(join(work, 'v2.hsibak'), password, deps)
  assert.equal(p.format, 2)
  assert.deepEqual(p.backup, { hsiVersion: '1.64.0', createdAt: '2026-10-06T10:00:00Z', hostname: 'HSI' })
  assert.deepEqual(p.contents, { users: 2, groups: 1, places: 3, shares: 1, connectors: 1, apps: ['kuma'], volumes: 1 })
  assert.ok(p.warnings.some(w => /\/srv\/data.*not connected/.test(w)) && p.warnings.some(w => /photos/.test(w)))
  await applyConfigRestore(p.token, 'u1', '1.2.3.4', deps)
  assert.deepEqual(calls.slice(-2), ['root.config.apply', 'root.config.secretsKey'])
  assert.equal(swapped.length, 1)
  await assert.rejects(applyConfigRestore(p.token, 'u1', '1.2.3.4', deps), /expired|unknown/i, 'a token is used once')

  // Conflicts block the apply; a newer backup is refused at the preview.
  check = { ...check, conflicts: [{ kind: 'uid-taken', name: 'alice', detail: '', command: '' }] }
  const blocked = await previewConfigRestore(join(work, 'v2.hsibak'), password, deps)
  assert.equal(blocked.conflicts.length, 1)
  await assert.rejects(applyConfigRestore(blocked.token, 'u1', 'ip', deps), /conflict/i)
  manifestVersion = '1.99.0'
  await assert.rejects(previewConfigRestore(join(work, 'v2.hsibak'), password, deps), /newer/)
  manifestVersion = '1.64.0'

  // Previews expire after 15 minutes.
  check = { ...check, conflicts: [] }
  const late = await previewConfigRestore(join(work, 'v2.hsibak'), password, deps)
  now += 16 * 60_000
  await sweepRestores(deps)
  await assert.rejects(applyConfigRestore(late.token, 'u1', 'ip', deps), /expired|unknown/i)

  // A v1 file: database only, no worker apply.
  calls.length = 0
  const v1 = await previewConfigRestore(join(work, 'v1.hsibak'), password, deps)
  assert.equal(v1.format, 1)
  await applyConfigRestore(v1.token, 'u1', 'ip', deps)
  assert.ok(!calls.includes('root.config.apply'))
  await rm(work, { recursive: true, force: true })
}

// Restore review follow-ups (#1): the secrets key is rolled back when the
// database swap fails, a bad secrets file stops before anything is applied,
// a cancelled preview is removed at once.
{
  const { encryptToFile, MAGIC_V2 } = await import('../services/config-backup')
  const { previewConfigRestore, applyConfigRestore, cancelConfigRestore } = await import('../services/config-restore')
  const { writeFile, mkdtemp: mkd, mkdir, readdir } = await import('node:fs/promises')
  const work = await mkd(join(tmpdir(), 'hsi-backup-test2-'))
  const password = 'a-long-test-password-123'
  await writeFile(join(work, 'plain'), Buffer.alloc(300, 1))
  await encryptToFile(join(work, 'plain'), join(work, 'v2.hsibak'), password, MAGIC_V2)
  let secrets = JSON.stringify({ HSI_SECRETS_KEY: 'b'.repeat(64) })
  const calls: string[] = []
  const swapFails = true
  const deps = {
    stagingRoot: async () => { const d = join(work, 'staging'); await mkdir(d, { recursive: true }); return d },
    worker: async (subject: string, payload: Record<string, unknown>) => {
      calls.push(subject)
      if (subject === 'root.config.unpack') {
        const dest = String(payload.dest)
        await mkdir(dest, { recursive: true })
        await writeFile(join(dest, 'database.db'), 'db')
        await writeFile(join(dest, 'secrets.json'), secrets)
        return { format: 2, hsiVersion: '1.65.0' }
      }
      if (subject === 'root.config.check') return { conflicts: [], apps: [], volumes: [] }
      if (subject === 'root.config.secretsKey') return { backup: '/opt/hsi/.env.before-restore-x' }
      return {}
    },
    validateDb: async () => {},
    countRestored: async () => ({ users: 0, groups: 0, places: 0, shares: 0, connectors: 0, placePaths: [] }),
    pathExists: async () => true,
    currentVersion: () => '1.65.0',
    currentSecretsKey: () => 'a'.repeat(64),
    envPath: () => '',
    swapDatabase: async () => { if (swapFails) throw new Error('disk full') },
    now: () => Date.now(),
  }
  const p = await previewConfigRestore(join(work, 'v2.hsibak'), password, deps)
  await assert.rejects(applyConfigRestore(p.token, 'u', 'ip', deps), /disk full/)
  assert.deepEqual(calls.slice(-3), ['root.config.apply', 'root.config.secretsKey', 'root.config.secretsRestore'])

  secrets = '{not json'
  calls.length = 0
  const bad = await previewConfigRestore(join(work, 'v2.hsibak'), password, deps)
  await assert.rejects(applyConfigRestore(bad.token, 'u', 'ip', deps), /secrets/i)
  assert.ok(!calls.includes('root.config.apply'), 'nothing applied with an unreadable secrets file')

  secrets = JSON.stringify({ HSI_SECRETS_KEY: 'b'.repeat(64) })
  const c = await previewConfigRestore(join(work, 'v2.hsibak'), password, deps)
  await cancelConfigRestore(c.token)
  assert.deepEqual(await readdir(join(work, 'staging')), [], 'a cancelled preview leaves nothing')
  await assert.rejects(applyConfigRestore(c.token, 'u', 'ip', deps), /expired|unknown/i)
  await rm(work, { recursive: true, force: true })
}

// The startup purge removes what an earlier run left, never a preview or an
// export this run has just started.
{
  const { purgeStaging } = await import('../services/config-restore')
  const { mkdtemp: mkd, mkdir, readdir, utimes } = await import('node:fs/promises')
  const root = await mkd(join(tmpdir(), 'hsi-staging-purge-'))
  await mkdir(join(root, 'restore-old'))
  await mkdir(join(root, 'export-old'))
  await mkdir(join(root, 'restore-new'))
  await mkdir(join(root, 'other'))
  const startedAt = Date.now()
  const past = new Date(startedAt - 60_000)
  for (const d of ['restore-old', 'export-old', 'other']) await utimes(join(root, d), past, past)
  await utimes(join(root, 'restore-new'), new Date(startedAt + 1_000), new Date(startedAt + 1_000))
  await purgeStaging(root, startedAt)
  assert.deepEqual((await readdir(root)).sort(), ['other', 'restore-new'])
  await rm(root, { recursive: true, force: true })
}

// Restore from the first-run assistant (#1, #12): a setup session opens the
// restore only while no administrator exists; a backup without one is refused.
{
  const { restoreCaller } = await import('../services/config-restore')
  assert.deepEqual(restoreCaller({ adminUserId: 'u1', setupSession: false, adminCount: 3 }), { userId: 'u1', setup: false })
  assert.deepEqual(restoreCaller({ adminUserId: null, setupSession: true, adminCount: 0 }), { userId: '', setup: true })
  assert.equal(restoreCaller({ adminUserId: null, setupSession: true, adminCount: 1 }), null, 'setup is over: a setup session opens nothing')
  assert.equal(restoreCaller({ adminUserId: null, setupSession: false, adminCount: 0 }), null)

  const { encryptToFile, MAGIC_V2 } = await import('../services/config-backup')
  const { previewConfigRestore } = await import('../services/config-restore')
  const { writeFile, mkdtemp: mkd, mkdir } = await import('node:fs/promises')
  const work = await mkd(join(tmpdir(), 'hsi-backup-test3-'))
  await writeFile(join(work, 'plain'), Buffer.alloc(300, 2))
  await encryptToFile(join(work, 'plain'), join(work, 'v2.hsibak'), 'a-long-test-password-123', MAGIC_V2)
  const deps = {
    stagingRoot: async () => { const d = join(work, 'staging'); await mkdir(d, { recursive: true }); return d },
    worker: async (subject: string, payload: Record<string, unknown>) => {
      if (subject === 'root.config.unpack') { await mkdir(String(payload.dest), { recursive: true }); await writeFile(join(String(payload.dest), 'database.db'), 'db'); return { format: 2, hsiVersion: '1.65.0' } }
      return { conflicts: [], apps: [], volumes: [] }
    },
    validateDb: async () => {},
    countRestored: async () => ({ users: 1, admins: 0, groups: 0, places: 0, shares: 0, connectors: 0, placePaths: [] }),
    pathExists: async () => true, currentVersion: () => '1.65.0', currentSecretsKey: () => undefined, envPath: () => '',
    swapDatabase: async () => {}, now: () => Date.now(),
  }
  await assert.rejects(previewConfigRestore(join(work, 'v2.hsibak'), 'a-long-test-password-123', deps), /administrator/)
  await rm(work, { recursive: true, force: true })
}
