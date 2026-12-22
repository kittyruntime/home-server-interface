import assert from 'node:assert/strict'
import './setup'

// The Activity panel is shared by every account: only an administrator empties it.
async function testClearNotifications() {
  const { notificationsRouter } = await import('../trpc/routers/notifications')
  let deleted = 0
  const ctx = (isAdmin: boolean): any => ({
    user: { userId: isAdmin ? 'a' : 'u', isAdmin },
    prisma: {
      user: { findUnique: async () => ({ isAdmin, isUserManager: isAdmin, mustChangePassword: false, capabilities: [] }) },
      notification: { deleteMany: async () => { deleted++; return { count: 3 } } },
      auditLog: { create: async () => ({}) },
    },
    req: { ip: '127.0.0.1', headers: {} },
  })
  await assert.rejects(() => notificationsRouter.createCaller(ctx(false)).clear(), (e: any) => e.code === 'FORBIDDEN')
  assert.equal(deleted, 0, 'a user who is not an administrator clears nothing')
  await notificationsRouter.createCaller(ctx(true)).clear()
  assert.equal(deleted, 1)
}
await testClearNotifications()

async function testJobMeta() {
  const m = await import('../services/job-meta')
  assert.equal(m.jobKind('fs.copy'), 'copy')
  assert.equal(m.jobKind('container.composeUp'), 'container')
  assert.equal(m.jobKind('fs.mkdir'), 'other')
  assert.deepEqual(m.decodeJobMeta(m.encodeJobMeta({ kind: 'copy', src: '/a/Films', dst: '/b/Archives' }), 'fs.copy'),
    { kind: 'copy', src: '/a/Films', dst: '/b/Archives' })
  assert.deepEqual(m.decodeJobMeta('{not json', 'fs.zip'), { kind: 'zip' })
  assert.deepEqual(m.decodeJobMeta(null, 'fs.unzip'), { kind: 'unzip' })
  assert.equal(m.decodeJobMeta(m.encodeJobMeta({ kind: 'copy', src: 'x'.repeat(5000) }), 'fs.copy').src!.length, 1024)
}
await testJobMeta()

async function testJobEventUpdate() {
  const { jobEventUpdate } = await import('../nats')
  const d = new Date('2026-11-09T12:00:00Z')
  assert.deepEqual(jobEventUpdate({ jobId: 'j', status: 'running' }, d), { status: 'running', startedAt: d })
  assert.deepEqual(jobEventUpdate({ jobId: 'j', status: 'failed', error: 'x' }, d), { status: 'failed', result: null, error: 'x', finishedAt: d })
  assert.deepEqual(jobEventUpdate({ jobId: 'j', status: 'completed', result: { ok: true } }, d), { status: 'completed', result: '{"ok":true}', error: null, finishedAt: d })
}
await testJobEventUpdate()

async function testStaleJobIds() {
  const { staleJobIds } = await import('../services/job-reconcile')
  const now = new Date('2026-11-09T12:00:00Z'); const old = new Date('2026-11-09T11:00:00Z'); const fresh = new Date('2026-11-09T11:59:50Z')
  // staleJobIds keeps jobs while the worker still holds messages
  assert.deepEqual(staleJobIds([{ id: 'a', createdAt: old }], { numPending: 0, numAckPending: 1 }, now), [])
  assert.deepEqual(staleJobIds([{ id: 'a', createdAt: old }], { numPending: 2, numAckPending: 0 }, now), [])
  assert.deepEqual(staleJobIds([{ id: 'a', createdAt: old }, { id: 'b', createdAt: fresh }], { numPending: 0, numAckPending: 0 }, now), ['a'])
}
await testStaleJobIds()

async function testActivityViews() {
  const a = await import('../services/activity')
  assert.deepEqual(a.jobWhere({ userId: 'u', isAdmin: false }), { OR: [{ userId: 'u' }, { userId: null }] })
  assert.deepEqual(a.jobWhere({ userId: 'u', isAdmin: true }), {})
  const created = new Date('2026-11-09T12:00:00Z')
  const job = { id: 'j', status: 'pending', action: 'fs.copy', userId: 'u2', meta: null, createdAt: created, startedAt: null, finishedAt: null, cancelledAt: null, error: null }
  const v = a.toTaskView(job, 'u1', new Map([['u2', 'marie']]))
  assert.equal(v.status, 'queued')
  assert.deepEqual(v.owner, { userId: 'u2', username: 'marie' })
  assert.equal(v.meta.kind, 'copy')
  assert.equal(a.toTaskView({ ...job, userId: 'u1', status: 'running' }, 'u1', new Map()).owner, 'me')
  assert.equal(a.toTaskView({ ...job, userId: null }, 'u1', new Map()).owner, 'system')
  assert.deepEqual(a.toTaskView({ ...job, userId: 'gone' }, 'u1', new Map()).owner, { userId: 'gone', username: null })
  assert.ok(a.isListed({ action: 'fs.copy', meta: null }))
  assert.ok(!a.isListed({ action: 'fs.mkdir', meta: null }))
  assert.ok(!a.isListed({ action: 'fs.delete', meta: '{"kind":"delete","internal":true}' }))

  const plan = { id: 'p1', name: 'Nuit', last: { status: 'running', start: '2026-11-09T11:00:00Z' }, progress: { percentDone: 0.42 } }
  const sys = a.systemTasks({ plans: [plan, { ...plan, id: 'p2', last: { status: 'success', start: 'x' }, progress: null }] } as any, null)
  assert.equal(sys.length, 1)
  assert.equal(sys[0]!.id, 'backup:p1')
  assert.equal(sys[0]!.percent, 42)
  assert.equal(sys[0]!.owner, 'system')
  assert.deepEqual(a.systemTasks(null, null), [])
  const upd = a.systemTasks(null, { from: '1.80.5', target: '1.81.0', requestedAt: '2026-11-09T11:30:00Z' })
  assert.equal(upd[0]!.kind, 'update')
  assert.equal(upd[0]!.meta.name, '1.81.0')

  const done = a.toHistoryView({ ...job, userId: 'u1', status: 'failed', cancelledAt: created, finishedAt: created }, 'u1', new Map())
  assert.equal(done.status, 'cancelled')
}
await testActivityViews()

async function testActivityRedaction() {
  const a = await import('../services/activity')
  const sysJob = { id: 's', kind: 'container', status: 'running', meta: { kind: 'container', name: 'media' }, owner: 'system', createdAt: 'x', startedAt: null, percent: null } as any
  // A non-admin sees that the system works, not on what (backup.status and app
  // details are admin only).
  assert.deepEqual(a.redactSystem(sysJob, false).meta, { kind: 'container' })
  assert.deepEqual(a.redactSystem(sysJob, true).meta, { kind: 'container', name: 'media' })
  const own = { ...sysJob, owner: 'me' }
  assert.deepEqual(a.redactSystem(own, false).meta, { kind: 'container', name: 'media' })
  const hist = { ...sysJob, status: 'failed', finishedAt: null, error: 'compose: secret path /srv/x' }
  assert.equal(a.redactSystem(hist, false).error, null)
}
await testActivityRedaction()

async function testCanCancel() {
  const a = await import('../services/activity')
  const own = { userId: 'u', action: 'fs.copy', status: 'running' }
  assert.equal(a.canCancel(own, 'u'), true)
  assert.equal(a.canCancel({ ...own, status: 'pending' }, 'u'), true)
  // Another user's task, even seen by an administrator, stays theirs.
  assert.equal(a.canCancel(own, 'admin'), false)
  assert.equal(a.canCancel({ ...own, action: 'container.composeUp' }, 'u'), false)
  assert.equal(a.canCancel({ ...own, status: 'completed' }, 'u'), false)
  assert.equal(a.canCancel({ ...own, userId: null }, 'u'), false)
  const created = new Date('2026-11-09T12:00:00Z')
  const job = { id: 'j', status: 'running', action: 'fs.zip', userId: 'u', meta: null, createdAt: created, startedAt: created, finishedAt: null, cancelledAt: null, error: null }
  assert.equal(a.toTaskView(job, 'u', new Map()).cancellable, true)
  assert.equal(a.toTaskView(job, 'other', new Map()).cancellable, false)
  // A cancel already asked for: the task is on its way out.
  assert.equal(a.toTaskView({ ...job, cancelledAt: created }, 'u', new Map()).cancellable, false)
}
await testCanCancel()

async function testTaskNotifications() {
  const n = await import('../services/task-notifications')
  const base = { userId: 'u', action: 'fs.copy', status: 'completed', error: null, meta: '{"kind":"copy","src":"/a/Films","dst":"/b/Archives"}', cancelledAt: null }
  const done = n.taskNotification(base)!
  assert.equal(done.eventType, 'task.completed')
  assert.equal(done.severity, 'info')
  assert.equal(done.userId, 'u')
  assert.equal(done.link, '/b/Archives')
  assert.equal(done.source, 'fs.copy')
  assert.equal(done.target, 'Archives')
  const failed = n.taskNotification({ ...base, status: 'failed', error: 'disk full' })!
  assert.equal(failed.eventType, 'task.failed')
  assert.equal(failed.severity, 'warning')
  assert.equal(failed.message, 'disk full')
  // Deleting: the folder the item was in.
  assert.equal(n.taskNotification({ ...base, action: 'fs.delete', meta: '{"kind":"delete","src":"/a/Films/x.mkv"}' })!.link, '/a/Films')
  // Containers have no folder to open.
  assert.equal(n.taskNotification({ ...base, action: 'container.composeUp', meta: '{"kind":"container","name":"media"}' })!.link, null)
  assert.equal(n.taskNotification({ ...base, action: 'container.composeUp', meta: '{"kind":"container","name":"media"}' })!.target, 'media')
  assert.equal(n.taskNotification({ ...base, status: 'failed', error: 'Cancelled', cancelledAt: new Date() }), null)
  assert.equal(n.taskNotification({ ...base, action: 'fs.finalize' }), null)
  assert.equal(n.taskNotification({ ...base, action: 'fs.mkdir' }), null)
  assert.equal(n.taskNotification({ ...base, userId: null }), null)
  assert.equal(n.taskNotification({ ...base, meta: '{"kind":"delete","internal":true}', action: 'fs.delete' }), null)
  assert.deepEqual(n.notificationWhere({ userId: 'u' }), { OR: [{ userId: null }, { userId: 'u' }] })
}
await testTaskNotifications()

async function testNotificationPruneScope() {
  const { pruneScope } = await import('../services/notifications')
  // Task results never push global alerts (or another user's results) out.
  assert.deepEqual(pruneScope(undefined), { userId: null })
  assert.deepEqual(pruneScope('u'), { userId: 'u' })
}
await testNotificationPruneScope()

async function testCancelledButFinished() {
  const a = await import('../services/activity')
  const n = await import('../services/task-notifications')
  const at = new Date('2026-11-09T12:00:00Z')
  const job = { id: 'j', status: 'completed', action: 'fs.move', userId: 'u', meta: '{"kind":"move","src":"/a/x","dst":"/b"}', createdAt: at, startedAt: at, finishedAt: at, cancelledAt: at, error: null }
  // A cancel that came too late (an instant rename): the task did finish.
  assert.equal(a.toHistoryView(job, 'u', new Map()).status, 'completed')
  assert.equal(n.taskNotification(job)?.eventType, 'task.completed')
  // A cancel that took: the job ended failed.
  assert.equal(a.toHistoryView({ ...job, status: 'failed', error: 'Cancelled' }, 'u', new Map()).status, 'cancelled')
  assert.equal(n.taskNotification({ ...job, status: 'failed', error: 'Cancelled' }), null)
}
await testCancelledButFinished()

async function testTtlCache() {
  const { ttlCache } = await import('../services/activity')
  let calls = 0
  let now = 0
  const get = ttlCache(async () => ++calls, 15_000, () => now)
  assert.equal(await get(), 1)
  now = 10_000
  assert.equal(await get(), 1, 'a fresh value is reused')
  now = 16_000
  assert.equal(await get(), 2, 'an old one is fetched again')
  // Callers at the same moment share one fetch.
  now = 40_000
  const [x, y] = await Promise.all([get(), get()])
  assert.equal(x, 3); assert.equal(y, 3)
}
await testTtlCache()

async function testReconcileAnnouncesLostJobs() {
  const { reconcileJobs, LOST_JOB_ERROR } = await import('../services/job-reconcile')
  const old = new Date(Date.now() - 3_600_000)
  const failed: string[] = []
  const ended: string[] = []
  const count = await reconcileJobs({
    unfinished: async () => [{ id: 'a', createdAt: old }, { id: 'b', createdAt: new Date() }],
    consumer: async () => ({ numPending: 0, numAckPending: 0 }),
    fail: async (ids, error) => { assert.equal(error, LOST_JOB_ERROR); failed.push(...ids); return ids },
    ended: id => { ended.push(id) },
  })
  assert.equal(count, 1)
  assert.deepEqual(failed, ['a'])
  // Waiters and the owner hear about it, like any other end.
  assert.deepEqual(ended, ['a'])
}
await testReconcileAnnouncesLostJobs()

async function testJobProgress() {
  const { createProgressBook } = await import('../services/job-progress')
  const book = createProgressBook()
  assert.equal(book.view('j'), null)
  book.record('j', { done: 0, total: 1000 }, 0)
  // Too early to tell a rate: the percent only.
  assert.deepEqual(book.view('j', 1_000), { percent: 0, remainingSec: null })
  book.record('j', { done: 250, total: 1000 }, 5_000)
  // 250 bytes in 5 s: 750 left take 15 s.
  assert.deepEqual(book.view('j', 5_000), { percent: 25, remainingSec: 15 })
  book.forget('j')
  assert.equal(book.view('j'), null)
  // A total of zero never divides by zero.
  book.record('k', { done: 0, total: 0 }, 0)
  assert.deepEqual(book.view('k', 10_000), { percent: 0, remainingSec: null })
}
await testJobProgress()

async function testTaskGetIsOwnerOnly() {
  const { tasksRouter } = await import('../trpc/routers/tasks')
  const job = { id: '7b6f1c2e-1111-4a4a-9a9a-123456789abc', status: 'completed', action: 'fs.copy', result: null, error: null, userId: 'alice' }
  const ctx = (userId: string, isAdmin: boolean): any => ({
    user: { userId, isAdmin },
    prisma: {
      user: { findUnique: async () => ({ isAdmin, isUserManager: isAdmin, mustChangePassword: false, capabilities: [] }) },
      job: { findUnique: async () => job },
    },
    req: { ip: '127.0.0.1', headers: {} },
  })
  // Another user's job is as good as missing: its paths and errors are theirs.
  await assert.rejects(() => tasksRouter.createCaller(ctx('bob', false)).get({ jobId: job.id }), (e: any) => e.code === 'NOT_FOUND')
  assert.equal((await tasksRouter.createCaller(ctx('alice', false)).get({ jobId: job.id })).status, 'completed')
  assert.equal((await tasksRouter.createCaller(ctx('admin', true)).get({ jobId: job.id })).status, 'completed')
}
await testTaskGetIsOwnerOnly()
