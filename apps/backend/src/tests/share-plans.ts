import assert from 'node:assert/strict'
import './setup'

async function testSharePlans() {
  const sp = await import('../services/sharing-plan')
  const row = (id: string, over: Partial<import('../services/sharing-plan').ShareRow> = {}) =>
    ({ id, placeId: `p-${id}`, smbName: null, readOnly: false, guestOk: false, enabled: true, hidden: false, place: { name: id, path: `/srv/${id}` }, ...over })
  const rows = [row('a'), row('b', { enabled: false })]

  // Overlay: nothing written, the change is visible.
  assert.deepEqual(sp.overlayShares(rows, { kind: 'create', row: row('c') }).map(r => r.id), ['a', 'b', 'c'])
  assert.equal(sp.overlayShares(rows, { kind: 'update', id: 'b', patch: { enabled: true } }).find(r => r.id === 'b')!.enabled, true)
  assert.equal(sp.overlayShares(rows, { kind: 'update', id: 'a', patch: { enabled: false } }).find(r => r.id === 'a')!.enabled, false)
  assert.deepEqual(sp.overlayShares(rows, { kind: 'remove', id: 'a' }).map(r => r.id), ['b'])
  assert.equal(rows.length, 2, 'overlay must not mutate its input')

  const plan = { steps: [{ kind: 'run', target: 'smbd', summary: 'reload' }], results: [{ status: 'done' }] }
  let commits = 0
  const deps = (over: Partial<import('../services/sharing-plan').SharePlanDeps> = {}) => ({
    smbdInstalled: async () => true,
    defs: async () => [],
    worker: async (subject: string) => (subject === 'root.plan.preview' ? { steps: plan.steps, fingerprint: 'f1' } : { ok: true, ...plan }) as any,
    commit: async () => { commits++ },
    serialize: <T>(fn: () => Promise<T>) => fn(),
    resync: async () => {},
    ...over,
  })

  // Preview writes nothing.
  const pv = await sp.previewShareChange('share.create', 'media', deps())
  assert.equal(pv.fingerprint, 'f1')
  assert.equal(commits, 0, 'preview must not write the DB')

  // Apply commits only after a successful plan.
  await sp.applyShareChange('share.create', 'media', 'f1', deps())
  assert.equal(commits, 1)
  const failed = await sp.applyShareChange('share.update', 'media', 'f1', deps({
    worker: async () => ({ ok: false, error: 'reload smbd failed', steps: plan.steps, results: [{ status: 'failed', error: 'x' }] }) as any,
  }))
  assert.equal(failed.ok, false)
  assert.equal(commits, 1, 'a failed plan must leave the DB unchanged')

  // Stale plan: CONFLICT.
  await assert.rejects(sp.applyShareChange('share.create', 'media', 'f1', deps({
    worker: async () => { throw Object.assign(new Error('changed'), { code: 'ESTALE' }) },
  })), (e: any) => e.code === 'CONFLICT')

  // Samba absent: create refused, remove only deletes the record.
  await assert.rejects(sp.previewShareChange('share.create', 'media', deps({ smbdInstalled: async () => false })),
    (e: any) => e.code === 'PRECONDITION_FAILED' && /apt install samba/.test(e.message))
  const nr = await sp.previewShareChange('share.remove', 'media', deps({ smbdInstalled: async () => false }))
  assert.equal(nr.fingerprint, sp.NO_SAMBA_FINGERPRINT)
  assert.match(nr.steps[0]!.summary, /Samba is not installed/)
  const nra = await sp.applyShareChange('share.remove', 'media', sp.NO_SAMBA_FINGERPRINT, deps({ smbdInstalled: async () => false }))
  assert.equal(nra.ok, true)
  assert.equal(commits, 2)
}
await testSharePlans()

// Review fixes: applying a share plan and automatic resyncs are serialized,
// and a failed apply brings Samba back to what the database says.
{
  const sp = await import('../services/sharing-plan')
  const { withShareLock } = await import('../services/sharing.service')
  const order: string[] = []
  await Promise.all([
    withShareLock(async () => { order.push('a1'); await new Promise(r => setTimeout(r, 20)); order.push('a2') }),
    withShareLock(async () => { order.push('b1'); order.push('b2') }),
  ])
  assert.deepEqual(order, ['a1', 'a2', 'b1', 'b2'], 'share syncs must not interleave')

  let inLock = false, resyncs = 0
  const base = {
    smbdInstalled: async () => true,
    defs: async () => { assert.ok(inLock, 'defs must be read under the lock'); return [] },
    worker: async () => { assert.ok(inLock, 'the plan must run under the lock'); return { ok: true, steps: [], results: [] } as any },
    commit: async () => { assert.ok(inLock, 'the DB write must happen under the lock') },
    serialize: async <T>(fn: () => Promise<T>) => { inLock = true; try { return await fn() } finally { inLock = false } },
    resync: async () => { assert.ok(!inLock, 'resync runs after the lock'); resyncs++ },
  }
  await sp.applyShareChange('share.remove', 'media', 'f1', base)
  assert.equal(resyncs, 0)
  await sp.applyShareChange('share.remove', 'media', 'f1', { ...base, worker: async () => ({ ok: false, steps: [], results: [] }) as any })
  assert.equal(resyncs, 1, 'a failed plan resyncs Samba to the database')
  await assert.rejects(sp.applyShareChange('share.create', 'media', 'f1', { ...base, commit: async () => { throw new Error('unique') } }))
  assert.equal(resyncs, 2, 'a failed DB write resyncs Samba to the database')
}

// Plans name what they changed in the audit log, not an opaque id.
{
  const { auditTarget } = await import('../trpc/index')
  assert.equal(auditTarget({ op: 'share.update', input: { id: 'ck1' } }, { target: 'media' }), 'media')
  assert.equal(auditTarget({ op: 'share.update', input: { id: 'ck1' } }, {}), 'ck1')
}

{
  const up = await import('../services/user-plan')
  const calls: string[] = []
  let inLock = false
  const smbStep = { kind: 'update', target: '/etc/nasui/samba/smb.conf', summary: 'Update' }
  const deps = (over: Record<string, unknown> = {}): any => ({
    smbdInstalled: async () => true,
    shareDefs: async () => [],
    currentShareDefs: async () => [{ validUsers: ['alice'] }],
    serialize: async <T>(fn: () => Promise<T>) => { inLock = true; try { return await fn() } finally { inLock = false } },
    resync: async () => { calls.push('resync') },
    commit: async () => { calls.push(`commit${inLock ? ':locked' : ''}`) },
    worker: async (subject: string, payload: any) => {
      calls.push(`${subject}:${payload.op}`)
      if (subject === 'root.plan.preview') {
        if (payload.op === 'smb.sync') return { steps: [smbStep, { kind: 'run', target: 'smbd', summary: 'reload' }], fingerprint: 's1' }
        if (payload.op === 'group.leave') return { steps: [], fingerprint: 'g1' }
        return { steps: [{ kind: 'run', target: 'alice', summary: 'useradd' }], fingerprint: 'u1' }
      }
      return { ok: true, steps: [], results: [{ status: 'done' }] }
    },
    ...over,
  })
  const input = { username: 'alice', password: 'pw123456', samba: true }

  const pc = await up.previewUserCreate(input, deps())
  assert.equal(pc.steps.at(-1)!.summary, 'Create the HSI user alice')
  assert.ok(!calls.some(c => c.startsWith('commit')), 'preview writes nothing')

  calls.length = 0
  const failed = await up.applyUserCreate(input, 'u1', deps({ worker: async () => ({ ok: false, error: 'useradd failed', steps: [], results: [{ status: 'failed' }] }) }))
  assert.equal(failed.ok, false)
  assert.ok(!calls.includes('commit'), 'a failed useradd creates no HSI user')
  const ok = await up.applyUserCreate(input, 'u1', deps())
  assert.equal(ok.ok, true)
  assert.equal(ok.results.at(-1)!.status, 'done')

  // Delete: smb.conf shown when it changes, fingerprint combined, commit under the lock.
  const pd = await up.previewUserDelete('alice', deps())
  assert.deepEqual(pd.steps.map(s => s.kind), ['update', 'run', 'delete'])
  assert.match(pd.steps.at(-1)!.summary, /stay on the server/)
  calls.length = 0
  const d = await up.applyUserDelete('alice', pd.fingerprint, deps())
  assert.equal(d.ok, true)
  assert.ok(calls.includes('commit:locked'), 'the delete commits under the share lock')
  await assert.rejects(up.applyUserDelete('alice', 'stale', deps()), (e: any) => e.code === 'CONFLICT')

  // No share access: no smb.conf step and no reload.
  const quiet = await up.previewUserDelete('alice', deps({
    currentShareDefs: async () => [],
    worker: async (subject: string, payload: any) =>
      payload.op === 'smb.sync' ? { steps: [{ kind: 'run', target: 'smbd', summary: 'reload' }], fingerprint: 's0' } : { steps: [], fingerprint: 'g0' },
  }))
  assert.deepEqual(quiet.steps.map(s => s.kind), ['delete'])

  // A user outside the share group: a worker before v1.80.3 sent null steps
  // and results for group.leave, which made the delete plan fail.
  const nullWorker = async (subject: string, _payload: any) =>
    subject === 'root.plan.preview' ? { steps: null, fingerprint: 'g0' } : { ok: true, steps: null, results: null }
  const outside = await up.previewUserDelete('alice', deps({ currentShareDefs: async () => [], worker: nullWorker }))
  assert.deepEqual(outside.steps.map(s => s.kind), ['delete'])
  const outsideDone = await up.applyUserDelete('alice', outside.fingerprint, deps({ currentShareDefs: async () => [], worker: nullWorker }))
  assert.equal(outsideDone.ok, true)

  // NFS files belong to the user: the exports drop them in the same plan, even
  // without Samba, so no export keeps a uid a later account could get.
  let sentNfs: any = null
  const nfsOnly = await up.previewUserDelete('alice', deps({
    smbdInstalled: async () => false,
    currentShareDefs: async () => [],
    nfsExports: async () => [{ path: '/srv/x', writeAs: '' }],
    currentNfsExports: async () => [{ path: '/srv/x', writeAs: 'alice' }],
    worker: async (_subject: string, payload: any) => {
      if (payload.op === 'smb.sync') { sentNfs = payload.input.nfs; return { steps: [{ kind: 'update', target: '/etc/exports.d/hsi.exports', summary: 'exports' }], fingerprint: 'n1' } }
      return { steps: [], fingerprint: 'g0' }
    },
  }))
  assert.deepEqual(sentNfs, { exports: [{ path: '/srv/x', writeAs: '' }] })
  // Their SFTP views go in the same plan.
  let sentSftp: any = null
  await up.previewUserDelete('alice', deps({
    smbdInstalled: async () => false, currentShareDefs: async () => [],
    sftpUsers: async () => [], currentSftpUsers: async () => [{ user: 'alice', shares: [] }],
    worker: async (_s: string, payload: any) => { if (payload.op === 'smb.sync') sentSftp = payload.input.sftp; return { steps: [], fingerprint: 'x' } },
  }))
  assert.deepEqual(sentSftp, { users: [] })
  assert.deepEqual(nfsOnly.steps.map(s => s.kind), ['update', 'delete'])

  // No share access, but smb.conf out of date: the user's delete does not
  // reconcile unrelated drift (no smb.conf step, no smbd reload).
  const drift = await up.previewUserDelete('alice', deps({ currentShareDefs: async () => [] }))
  assert.deepEqual(drift.steps.map(s => s.kind), ['delete'], 'only shares naming the user bring smb.conf into the plan')

  // group.leave failing with an exception after smb.conf was written resyncs.
  calls.length = 0
  const baseWorker = deps().worker
  await assert.rejects(up.applyUserDelete('alice', pd.fingerprint, deps({
    worker: async (subject: string, payload: any) => {
      if (subject === 'root.plan.apply' && payload.op === 'group.leave') throw Object.assign(new Error('changed'), { code: 'ESTALE' })
      return baseWorker(subject, payload)
    },
  })))
  assert.ok(calls.includes('resync'), 'a worker error after smb.conf was written resyncs')

  // A failed DB delete after smb.conf was written resyncs.
  calls.length = 0
  const failedDelete = await up.applyUserDelete('alice', pd.fingerprint, deps({ commit: async () => { throw new Error('db') } }))
  assert.equal(failedDelete.ok, false, 'a failed database delete is reported with the steps that ran')
  assert.equal(failedDelete.results.at(-1)!.status, 'failed')
  assert.ok(calls.includes('resync'))
}

{
  const { dropUserFromDefs } = await import('../services/sharing.service')
  const defs = [{ name: 'm', path: '/m', readOnly: false, guestOk: false, validUsers: ['alice', 'bob'], writeUsers: ['alice'], unavailable: false }]
  assert.deepEqual(dropUserFromDefs(defs, 'alice')[0], { ...defs[0], validUsers: ['bob'], writeUsers: [] })
}

// The password of a planned user creation never reaches the audit log.
{
  const { redactForAudit } = await import('../trpc/index')
  const logged = JSON.stringify(redactForAudit({ op: 'user.create', input: { username: 'alice', password: 'pw123456' }, fingerprint: 'f' }))
  assert.ok(!logged.includes('pw123456') && logged.includes('alice'))
  // An encrypted dataset's passphrase never reaches the audit log.
  const zlogged = JSON.stringify(redactForAudit({ op: 'zfs.key.load', input: { name: 'tank/secret', passphrase: 'correct horse', keep: true }, fingerprint: 'f' }))
  assert.ok(!zlogged.includes('correct horse') && zlogged.includes('tank/secret'))
}
