import assert from 'node:assert/strict'
import { memoryStore } from './helpers'
import './setup'

const watch = await import('../services/update-watch')
const conn = await import('../services/notification-connectors')
const transports = await import('../services/notification-transports')
const queue = await import('../services/notification-queue')

async function testHealthRoute() {
  const Fastify = (await import('fastify')).default
  const { healthRoutes } = await import('../routes/health')
  const probe = async (worker: boolean, db: boolean, from: { remoteAddress?: string; headers?: Record<string, string> } = {}) => {
    const app = Fastify()
    await app.register(healthRoutes, { worker: () => worker, db: async () => db })
    const res = await app.inject({ method: 'GET', url: '/health', remoteAddress: from.remoteAddress ?? '127.0.0.1', headers: from.headers })
    await app.close()
    return { status: res.statusCode, body: res.json() }
  }
  const ok = await probe(true, true)
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, { status: 'ok', worker: true, db: true, version: 'dev' })
  const dbDown = await probe(true, false)
  assert.equal(dbDown.status, 503)
  assert.equal(dbDown.body.db, false)
  assert.equal(dbDown.body.worker, true)
  assert.equal(dbDown.body.status, 'degraded')
  const workerDown = await probe(false, true)
  assert.equal(workerDown.status, 503)
  assert.equal(workerDown.body.worker, false)
  assert.equal(workerDown.body.version, 'dev')
  // The version and the database state are for the update gate on loopback only;
  // other callers, and requests a local proxy forwards, see what they saw before.
  assert.deepEqual((await probe(true, true, { remoteAddress: '::1' })).body.version, 'dev')
  assert.deepEqual((await probe(true, true, { remoteAddress: '::ffff:127.0.0.1' })).body.db, true)
  const remote = await probe(true, true, { remoteAddress: '192.168.1.20' })
  assert.equal(remote.status, 200)
  assert.deepEqual(remote.body, { status: 'ok', worker: true })
  assert.deepEqual((await probe(true, false, { remoteAddress: '192.168.1.20' })).body, { status: 'degraded', worker: true })
  assert.deepEqual((await probe(true, true, { headers: { 'x-forwarded-for': '192.168.1.20' } })).body, { status: 'ok', worker: true })
  assert.deepEqual((await probe(true, true, { headers: { 'x-real-ip': '192.168.1.20' } })).body, { status: 'ok', worker: true })
  assert.deepEqual((await probe(true, true, { headers: { forwarded: 'for=192.168.1.20' } })).body, { status: 'ok', worker: true })
  // A database that never answers is reported down instead of hanging the probe.
  const { checkDatabase } = await import('../routes/health')
  const started = Date.now()
  assert.equal(await checkDatabase(() => new Promise(() => {}), 50), false)
  assert.ok(Date.now() - started < 1000)
  assert.equal(await checkDatabase(async () => 1, 50), true)
  assert.equal(await checkDatabase(async () => { throw new Error('down') }, 50), false)
}

await testHealthRoute()

async function testSharedProbeAndSlowWorker() {
  const { shareProbe } = await import('../routes/health')
  let runs = 0
  let release: (v: boolean) => void = () => {}
  const probe = shareProbe(() => { runs++; return new Promise<boolean>(r => { release = r }) }, 2_000)
  const calls = Promise.all([probe(), probe(), probe()])
  release(true)
  assert.deepEqual(await calls, [true, true, true])
  assert.equal(runs, 1, 'concurrent calls share one query')
  assert.equal(await probe(), true)
  assert.equal(runs, 1, 'the result is cached')
  const expiring = shareProbe(async () => { runs++; return true }, 0)
  await expiring(); await expiring()
  assert.equal(runs, 3, 'an expired result is probed again')

  // A worker that never answers delays update.status by the 2 s cap at most.
  let asked: number | undefined
  const never = (_s: string, _p: Record<string, unknown>, timeout?: number) => { asked = timeout; return new Promise<never>(() => {}) }
  const started = Date.now()
  assert.equal(await watch.readWorkerUpdateStatus(never as any, 50), null)
  assert.ok(Date.now() - started < 1000)
  assert.equal(asked, 50)
  const answer = { last: null, current: 'v1', previous: [] }
  assert.deepEqual(await watch.readWorkerUpdateStatus((async () => answer) as any), answer)
  assert.equal(await watch.readWorkerUpdateStatus((async () => { throw new Error('down') }) as any), null)
}

await testSharedProbeAndSlowWorker()

async function testReviewFixes() {
  const key = Buffer.alloc(32, 5)

  // Live preview must not put form secrets in a GET query string (request logs).
  const { notificationsRouter } = await import('../trpc/routers/notifications')
  assert.equal((notificationsRouter as any)._def.procedures.renderPreview._def.type, 'mutation')

  // URLs with credentials are rejected: fetch refuses them and echoes the URL in its error.
  assert.throws(() => conn.mergeConnectorInput({ type: 'webhook', method: 'POST', url: 'https://u:pw@host.test/x', headers: '{}', bodyTemplate: '' }, null), /credentials/)

  // Transport errors never carry the secret URL or header values.
  const secretHook = { type: 'webhook' as const, method: 'POST', url: 'https://hooks.test/SECRETPATH?token=abc', headers: { Authorization: 'Bearer HDRSECRET' }, bodyTemplate: '{}' }
  const leaky = (async (url: string, init: any) => { throw new Error(`failed ${url} with ${init.headers.Authorization}`) }) as any
  const res = await transports.deliverResolved(secretHook, sampleLikeEvent(), { fetchImpl: leaky })
  assert.equal(res.ok, false)
  assert.ok(!res.error!.includes('SECRETPATH') && !res.error!.includes('abc') && !res.error!.includes('HDRSECRET'), res.error ?? '')

  // Masked secrets are only reused for the same destination.
  const prevHook = { type: 'webhook' as const, method: 'POST', url: 'https://discord.com/api/webhooks/1/s', headers: { Authorization: 'Bearer k' }, bodyTemplate: '{}' }
  assert.throws(() => conn.mergeConnectorInput(
    { type: 'webhook', method: 'POST', url: 'https://evil.test/collect', headers: JSON.stringify({ Authorization: conn.SECRET_MASK }), bodyTemplate: '{}' }, prevHook), /re-enter/)
  assert.throws(() => conn.mergeConnectorInput(
    { type: 'webhook', method: 'POST', url: 'https://evil.test/…', headers: '{}', bodyTemplate: '{}' }, prevHook), /re-enter/)
  // Same origin, new path: the masked header is kept.
  const samOrigin = conn.mergeConnectorInput(
    { type: 'webhook', method: 'POST', url: 'https://discord.com/api/webhooks/2/t', headers: JSON.stringify({ Authorization: conn.SECRET_MASK }), bodyTemplate: '{}' }, prevHook)
  assert.equal(samOrigin.type === 'webhook' && samOrigin.headers.Authorization, 'Bearer k')

  const prevMail = { type: 'smtp' as const, smtp: {
    host: 'smtp.example.com', port: 587, security: 'starttls' as const, username: 'nas', password: 'pw',
    from: 'nas@example.com', to: ['me@example.com'], subjectTemplate: 's', bodyTemplate: 'b',
  } }
  assert.throws(() => conn.mergeConnectorInput({ type: 'smtp', smtp: { ...prevMail.smtp, host: 'evil.test', password: '' } }, prevMail), /re-enter/)
  assert.throws(() => conn.mergeConnectorInput({ type: 'smtp', smtp: { ...prevMail.smtp, username: 'other', password: '' } }, prevMail), /re-enter/)
  // No authentication at all: nothing to re-enter.
  const noAuth = conn.mergeConnectorInput({ type: 'smtp', smtp: { ...prevMail.smtp, host: 'relay.test', username: '', password: '' } }, prevMail)
  assert.equal(noAuth.type === 'smtp' && noAuth.smtp.password, '')

  // Unreadable stored secrets: an SMTP save with username and no password is refused.
  assert.throws(() => conn.mergeConnectorInput({ type: 'smtp', smtp: { ...prevMail.smtp, password: '' } }, null, { unreadable: true }), (e: Error) => e.name === 'SecretsError')

  // A row left in "sending" by an aborted tick (no restart) is retried on the next tick.
  {
    const { store, rows } = memoryStore({ c: { enabled: true, rateLimitPerMinute: 10 } })
    const t = new Date('2026-09-28T09:00:00.000Z')
    await queue.enqueue(store, ['c'], sampleLikeEvent(), t)
    rows[0]!.status = 'sending'
    await queue.runDeliveryTick(store, async () => ({ ok: true }), t)
    assert.equal(rows[0]!.status, 'sent')
  }

  void key
  function sampleLikeEvent() {
    return { type: 'alert.raised' as const, severity: 'warning' as const, source: 's', target: 't', message: 'm', time: '2026-09-28T09:00:00.000Z' }
  }
}

await testReviewFixes()
