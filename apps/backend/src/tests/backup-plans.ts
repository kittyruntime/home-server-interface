import assert from 'node:assert/strict'
import './setup'

async function testBackupFindings() {
  const { backupFindings } = await import('../services/backup-status')
  const base = { configExists: true, engine: { installed: true, version: '0.19.1' }, repositories: [], plans: [] }
  const plan = (id: string, status: 'success' | 'failed', error?: string) => ({ id, name: id, type: 'versions' as const, enabled: true, schedule: { every: 'daily', minute: 0, hour: 2, weekday: 0 }, nextRun: null, progress: null, last: { start: '2026-10-20T02:00:00Z', status, error } })
  assert.deepEqual(backupFindings({ ...base, plans: [plan('a', 'success')] } as any), [])
  const f = backupFindings({ ...base, plans: [plan('a', 'failed', 'disk full'), plan('b', 'failed', 'vaultwarden did not start again: port in use')] } as any)
  assert.deepEqual(f.map(x => [x.target, x.severity]), [['plan:a', 'warning'], ['plan:b', 'critical']])
  const noEngine = backupFindings({ ...base, engine: { installed: false, version: '' }, plans: [plan('a', 'success')] } as any)
  assert.deepEqual(noEngine.map(x => x.target), ['engine'])
  const repoFail = backupFindings({ ...base, repositories: [{ id: 'r', name: 'USB', type: 'local', check: { every: 'weekly', hour: 4, weekday: 0, day: 1, subset: '5%' }, hasPassword: true, nextCheck: null, lastCheck: { start: 'x', status: 'failed', error: 'pack abc damaged' } }] } as any)
  assert.deepEqual(repoFail.map(x => [x.target, x.severity]), [['repository:r', 'critical']])
}

async function testBackupPlanOpsAreAdminOnlyAndRedacted() {
  const sp = await import('../services/storage-plan')
  for (const op of ['backup.plan.save', 'backup.plan.remove', 'backup.repository.save', 'backup.repository.remove', 'backup.restore']) {
    assert.ok((sp.PLAN_OPS as readonly string[]).includes(op), op)
  }
  const { redactForAudit } = await import('../trpc/index')
  const red = JSON.stringify(redactForAudit({ op: 'backup.repository.save', input: { secrets: { password: 'PW1', accessKeyId: 'AK1', secretAccessKey: 'SK1', restPassword: 'RP1', sshKeyPath: '/root/KEY1' } } }))
  for (const s of ['PW1', 'AK1', 'SK1', 'RP1', 'KEY1']) assert.ok(!red.includes(s), s)
}

await testBackupFindings()
await testBackupPlanOpsAreAdminOnlyAndRedacted()

async function testBackupReviewFixes() {
  const { BACKUP_ALERT_SOURCE, migrateRsyncPlans } = await import('../services/backup-status')
  // Dotted like every other source: the Alerts filter and notification rules match on "backup.".
  assert.ok(BACKUP_ALERT_SOURCE.startsWith('backup.') && BACKUP_ALERT_SOURCE.split('.')[0] + '.' === 'backup.')

  // A wrong re-authentication is FORBIDDEN: the dashboard logs out on any 401.
  const bcrypt = (await import('bcryptjs')).default
  const { backupRouter } = await import('../trpc/routers/backup')
  const hash = await bcrypt.hash('right', 4)
  const caller = backupRouter.createCaller({ user: { userId: 'u', isAdmin: true }, prisma: { user: { findUnique: async () => ({ password: hash }) }, auditLog: { create: async () => ({}) } }, req: { ip: '127.0.0.1', headers: {} } } as any)
  await assert.rejects(() => caller.password({ repository: '11111111-1111-1111-1111-111111111111', currentPassword: 'wrong' }), (e: any) => e.code === 'FORBIDDEN' && e.message === 'Wrong password')

  // The migration retries until the worker answers, then migrates once.
  const calls: string[] = []
  let failures = 2
  const delays: number[] = []
  await migrateRsyncPlans({
    request: async (subject: string) => {
      calls.push(subject)
      if (subject === 'root.backup.status') {
        if (failures-- > 0) throw new Error('no responders')
        return { configExists: false }
      }
      return { migrated: 1, skipped: [] }
    },
    rows: async () => [{ id: 'x' }],
    sleep: async (ms: number) => { delays.push(ms) },
  })
  assert.deepEqual(calls, ['root.backup.status', 'root.backup.status', 'root.backup.status', 'root.backup.migrate'])
  assert.deepEqual(delays, [1000, 2000])
  // An existing configuration stops it without a migrate call.
  const calls2: string[] = []
  await migrateRsyncPlans({ request: async (s: string) => { calls2.push(s); return { configExists: true } }, rows: async () => [], sleep: async () => {} })
  assert.deepEqual(calls2, ['root.backup.status'])
}

await testBackupReviewFixes()

async function testBcryptjs2HashesStillVerify() {
  const bcrypt = (await import('bcryptjs')).default
  // Made by bcryptjs 2.4.3: user and share link passwords stored before the upgrade.
  const v2 = '$2a$04$5n6u70nGqMd78LNkw1KklOq8DVrmIeXUSw2vSTrjZxsqTS/4WxavK'
  assert.equal(await bcrypt.compare('hsi-v2-password', v2), true)
  assert.equal(await bcrypt.compare('wrong', v2), false)
  // New hashes use the $2b$ prefix and verify the same way.
  const v3 = await bcrypt.hash('hsi-v2-password', 4)
  assert.ok(v3.startsWith('$2b$04$'))
  assert.equal(await bcrypt.compare('hsi-v2-password', v3), true)
}

await testBcryptjs2HashesStillVerify()

async function testBackupFinalFixes() {
  const { backupFindings, backupTargets } = await import('../services/backup-status')
  const base = { configExists: true, engine: { installed: true, version: '0.19.1' }, repositories: [], plans: [], migrationSkipped: [] }
  // Former rsync plans the migration skipped stay a warning until the admin dismisses them.
  assert.deepEqual(backupFindings(base as any), [])
  const skipped = backupFindings({ ...base, migrationSkipped: [{ name: 'Old mirror', error: 'invalid absolute backup path' }] } as any)
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0]!.target, 'migration')
  assert.equal(skipped[0]!.severity, 'warning')
  assert.ok(skipped[0]!.message.includes('Old mirror (invalid absolute backup path)'))
  assert.ok(backupTargets(base as any).includes('migration'), 'a dismissed list clears its alert')

  // An interrupted check raises no corruption alert; an interrupted run is a warning.
  const check = (error: string) => ({ id: 'r', name: 'USB', type: 'local', check: { every: 'weekly', hour: 4, weekday: 0, day: 1, subset: '5%' }, hasPassword: true, nextCheck: null, lastCheck: { start: 'x', status: 'failed', error } })
  assert.deepEqual(backupFindings({ ...base, repositories: [check('interrupted')] } as any), [])
  assert.equal(backupFindings({ ...base, repositories: [check('pack damaged')] } as any)[0]!.severity, 'critical')
  const run = (error: string) => ({ id: 'a', name: 'Photos', type: 'versions', enabled: true, schedule: { every: 'daily', minute: 0, hour: 2, weekday: 0 }, nextRun: null, progress: null, last: { start: 'x', status: 'failed', error } })
  const interruptedRun = backupFindings({ ...base, plans: [run('interrupted')] } as any)
  assert.equal(interruptedRun[0]!.severity, 'warning')
  assert.ok(interruptedRun[0]!.message.includes('was interrupted'))
  assert.equal(backupFindings({ ...base, plans: [run('interrupted; vaultwarden did not start again: x')] } as any)[0]!.severity, 'critical')

  // A user deleted while their session lives on gets a refusal, not a server error.
  const { backupRouter } = await import('../trpc/routers/backup')
  const gone = backupRouter.createCaller({ user: { userId: 'gone', isAdmin: true }, prisma: { user: { findUnique: async () => null }, auditLog: { create: async () => ({}) } }, req: { ip: '127.0.0.1', headers: {} } } as any)
  await assert.rejects(() => gone.password({ repository: '11111111-1111-1111-1111-111111111111', currentPassword: 'x' }), (e: any) => e.code === 'FORBIDDEN')

  // backup.* and tls.* plan operations are for admins only, even with the storage capability.
  const { storageRouter } = await import('../trpc/routers/storage')
  const member = storageRouter.createCaller({ user: { userId: 'm', isAdmin: false, capabilities: ['storage'] }, prisma: { auditLog: { create: async () => ({}) } }, req: { ip: '127.0.0.1', headers: {} } } as any)
  for (const op of ['backup.plan.save', 'backup.plan.remove', 'backup.repository.save', 'backup.repository.remove', 'backup.restore', 'tls.enable'] as const) {
    await assert.rejects(() => member.plan({ op, input: {} }), (e: any) => e.code === 'FORBIDDEN', op)
    await assert.rejects(() => member.execute({ op, input: {}, fingerprint: 'f' }), (e: any) => e.code === 'FORBIDDEN', op)
  }

  // The worker's refusal code reaches the dashboard in the error data.
  const { workerErrorCode, router, publicProcedure, protectedProcedure } = await import('../trpc/index')
  const { TRPCError } = await import('@trpc/server')
  const r = router({
    fail: publicProcedure.mutation(() => { throw Object.assign(new Error('This replaces 2 files'), { code: 'ECONFIRM' }) }),
    protected: protectedProcedure.query(() => 'ok'),
    publicUnauthorized: publicProcedure.query(() => { throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Wrong password' }) }),
    publicSameMessage: publicProcedure.query(() => { throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Session token is invalid or expired.' }) }),
  })
  const err = await r.createCaller({} as any).fail().then(() => null, (e: unknown) => e as InstanceType<typeof TRPCError>)
  assert.ok(err)
  assert.equal(workerErrorCode(err), 'ECONFIRM')
  const shape = (r as any)._def._config.errorFormatter({ shape: { message: err.message, code: -32603, data: { code: 'INTERNAL_SERVER_ERROR' } }, error: err, type: 'mutation', path: 'fail', input: undefined, ctx: {} })
  assert.equal(shape.data.workerCode, 'ECONFIRM')
  assert.equal(workerErrorCode(new TRPCError({ code: 'BAD_REQUEST', cause: Object.assign(new Error('x'), { code: 'not a code' }) })), undefined)
  const formatError = (error: InstanceType<typeof TRPCError>, path: string) => (r as any)._def._config.errorFormatter({
    shape: { message: error.message, code: -32001, data: { code: error.code } }, error, type: 'query', path, input: undefined, ctx: {},
  })
  const rejectedSession = await r.createCaller({ user: null } as any).protected().then(() => null, (e: unknown) => e as InstanceType<typeof TRPCError>)
  const rejectedPublic = await r.createCaller({} as any).publicUnauthorized().then(() => null, (e: unknown) => e as InstanceType<typeof TRPCError>)
  const rejectedPublicSameMessage = await r.createCaller({} as any).publicSameMessage().then(() => null, (e: unknown) => e as InstanceType<typeof TRPCError>)
  assert.equal(formatError(rejectedSession!, 'protected').data.sessionInvalid, true)
  assert.equal(formatError(rejectedPublic!, 'publicUnauthorized').data.sessionInvalid, false)
  assert.equal(formatError(rejectedPublicSameMessage!, 'publicSameMessage').data.sessionInvalid, false)

  // A mutation is audited with its path, the target read from its raw input and the redacted input.
  const { adminProcedure } = await import('../trpc/index')
  const z = (await import('zod')).z
  const logged: any[] = []
  const audited = router({ mount: adminProcedure.input(z.object({ device: z.string(), password: z.string() })).mutation(() => 'ok') })
  await audited.createCaller({ user: { userId: 'u', isAdmin: true }, prisma: { auditLog: { create: async ({ data }: any) => { logged.push(data); return {} } } }, req: { ip: '127.0.0.1', headers: {} } } as any)
    .mount({ device: 'sdb1', password: 'hunter2' })
  assert.equal(logged.length, 1)
  assert.equal(logged[0].action, 'mount')
  assert.equal(logged[0].target, 'sdb1')
  assert.ok(logged[0].meta.includes('sdb1') && !logged[0].meta.includes('hunter2'))
}

await testBackupFinalFixes()
