import assert from 'node:assert/strict'
import './setup'
import { memoryStore } from './helpers'

const secrets = await import('../services/secrets')

async function testSecrets() {
  const key = Buffer.alloc(32, 7)
  const other = Buffer.alloc(32, 8)

  const enc = secrets.encryptSecret('https://discord.com/api/webhooks/1/abc', key)
  assert.ok(secrets.isEncrypted(enc))
  assert.ok(enc.startsWith('enc:v1:'))
  assert.ok(!enc.includes('discord'))
  assert.equal(secrets.decryptSecret(enc, key), 'https://discord.com/api/webhooks/1/abc')
  // Random IV: same plaintext, different ciphertext.
  assert.notEqual(secrets.encryptSecret('x', key), secrets.encryptSecret('x', key))

  assert.throws(() => secrets.decryptSecret(enc, other), (e: Error) => e instanceof secrets.SecretsError && e.message === secrets.UNREADABLE_SECRETS)
  const parts = enc.split(':')
  parts[4] = Buffer.from('tampered').toString('base64')
  assert.throws(() => secrets.decryptSecret(parts.join(':'), key), secrets.SecretsError)
  assert.throws(() => secrets.encryptSecret('x', null), /HSI_SECRETS_KEY missing/)

  // Legacy plaintext is returned as-is; encrypted values need the key.
  assert.equal(secrets.revealSecret('plain', null), 'plain')
  assert.equal(secrets.revealSecret(enc, key), 'https://discord.com/api/webhooks/1/abc')
  assert.throws(() => secrets.revealSecret(enc, null), /HSI_SECRETS_KEY missing/)

  const prev = process.env.HSI_SECRETS_KEY
  process.env.HSI_SECRETS_KEY = 'ab'.repeat(32)
  assert.equal(secrets.secretsKey()?.length, 32)
  process.env.HSI_SECRETS_KEY = 'too-short'
  assert.equal(secrets.secretsKey(), null)
  if (prev === undefined) delete process.env.HSI_SECRETS_KEY
  else process.env.HSI_SECRETS_KEY = prev
}

await testSecrets()

const conn = await import('../services/notification-connectors')

async function testConnectorShapes() {
  const key = Buffer.alloc(32, 3)
  const webhook = {
    type: 'webhook' as const, method: 'POST', url: 'https://discord.com/api/webhooks/1/secret',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer t0k' }, bodyTemplate: '{}',
  }
  const stored = conn.toStoredFields(webhook, key)
  assert.ok(!stored.url.includes('secret'))
  const storedHeaders = JSON.parse(stored.headers)
  assert.equal(storedHeaders['Content-Type'], 'application/json')
  assert.ok(storedHeaders.Authorization.startsWith('enc:v1:'))
  assert.deepEqual(conn.resolveStored(stored, key), webhook)

  // Public shape: nothing secret leaves the server.
  const row = { ...stored, id: 'c1', name: 'd', enabled: true, rateLimitPerMinute: 10, createdAt: new Date() }
  const pub = conn.toPublicConnector(row, key)
  assert.equal(pub.url, 'https://discord.com/…')
  assert.deepEqual(JSON.parse(pub.headers), { 'Content-Type': 'application/json', 'Authorization': conn.SECRET_MASK })
  assert.equal(pub.secretsUnreadable, false)
  assert.ok(!JSON.stringify(pub).includes('webhooks/1/secret') && !JSON.stringify(pub).includes('t0k'))

  // Saving the masked form keeps every stored secret.
  const kept = conn.mergeConnectorInput(
    { type: 'webhook', method: 'POST', url: pub.url, headers: pub.headers, bodyTemplate: '{}' },
    webhook,
  )
  assert.deepEqual(kept, webhook)
  // Empty URL keeps too; a new value replaces; a removed header disappears.
  const changed = conn.mergeConnectorInput(
    { type: 'webhook', method: 'PUT', url: 'https://ntfy.sh/topic', headers: '{"Content-Type":"text/plain"}', bodyTemplate: 'x' },
    webhook,
  )
  assert.equal(changed.type === 'webhook' && changed.url, 'https://ntfy.sh/topic')
  assert.deepEqual(changed.type === 'webhook' && changed.headers, { 'Content-Type': 'text/plain' })
  const emptyUrl = conn.mergeConnectorInput({ type: 'webhook', method: 'POST', url: '', headers: '{}', bodyTemplate: '{}' }, webhook)
  assert.equal(emptyUrl.type === 'webhook' && emptyUrl.url, webhook.url)
  // A mask with nothing stored cannot be resolved.
  assert.throws(() => conn.mergeConnectorInput({ type: 'webhook', method: 'POST', url: pub.url, headers: '{}', bodyTemplate: '' }, null), (e: Error) => e.name === 'SecretsError')
  // Invalid URL is rejected.
  assert.throws(() => conn.mergeConnectorInput({ type: 'webhook', method: 'POST', url: 'ftp://x', headers: '{}', bodyTemplate: '' }, null), /http/)

  // SMTP: the password never leaves, an empty password keeps the stored one.
  const smtp = { type: 'smtp' as const, smtp: {
    host: 'smtp.example.com', port: 587, security: 'starttls' as const, username: 'nas', password: 'pw',
    from: 'nas@example.com', to: ['me@example.com'], subjectTemplate: 's', bodyTemplate: 'b',
  } }
  const smtpStored = conn.toStoredFields(smtp, key)
  assert.ok(!smtpStored.config.includes('"pw"'))
  const smtpPub = conn.toPublicConnector({ ...smtpStored, id: 'c2', name: 'm', enabled: true, rateLimitPerMinute: 10, createdAt: new Date() }, key)
  assert.equal(smtpPub.smtp?.passwordSet, true)
  assert.ok(!JSON.stringify(smtpPub).includes('"pw"'))
  const smtpKept = conn.mergeConnectorInput({ type: 'smtp', smtp: { ...smtp.smtp, password: '' } }, smtp)
  assert.equal(smtpKept.type === 'smtp' && smtpKept.smtp.password, 'pw')

  // Wrong key: the public shape flags it instead of throwing.
  const bad = conn.toPublicConnector(row, Buffer.alloc(32, 4))
  assert.equal(bad.secretsUnreadable, true)
  assert.equal(bad.url, conn.SECRET_MASK)

  // Legacy plaintext rows resolve without a key.
  assert.equal((conn.resolveStored({ type: 'webhook', method: 'POST', url: 'https://a.test/x', headers: '{}', bodyTemplate: '', config: '{}' }, null) as any).url, 'https://a.test/x')
}

await testConnectorShapes()

const transports = await import('../services/notification-transports')
const nodemailer = (await import('nodemailer')).default

async function testTransports() {
  const event = {
    type: 'alert.raised' as const, severity: 'critical' as const, source: 'storage.raid',
    target: 'md0\r\nBcc: evil@example.com', message: 'Array degraded', time: '2026-09-28T08:00:00.000Z',
  }

  // Webhook: exactly one attempt, errors reported.
  let calls = 0
  const ok = await transports.sendWebhook(
    { method: 'POST', url: 'https://example.test/hook', headers: {}, body: '{}' },
    (async () => { calls++; return new Response(null, { status: 204 }) }) as any,
  )
  assert.deepEqual([calls, ok.ok, ok.status], [1, true, 204])
  const http = await transports.sendWebhook({ method: 'POST', url: 'https://example.test/hook', headers: {}, body: '{}' },
    (async () => new Response('no', { status: 500 })) as any)
  assert.deepEqual([http.ok, http.error], [false, 'HTTP 500'])

  // Email rendering: plain interpolation, single-line subject.
  const smtp = {
    host: 'smtp.example.com', port: 587, security: 'starttls' as const, username: '', password: '',
    from: 'nas@example.com', to: ['me@example.com'], subjectTemplate: '[{{event.severity}}] {{event.target}}',
    bodyTemplate: '{{event.message}} "quoted"',
  }
  const mail = transports.renderEmail(smtp, event)
  assert.equal(mail.subject, '[critical] md0 Bcc: evil@example.com')
  assert.ok(!/[\r\n]/.test(mail.subject))
  assert.equal(mail.text, 'Array degraded "quoted"')

  // Delivery through nodemailer's stream transport (no network).
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true })
  let raw = ''
  const sender = { sendMail: async (m: any) => { const info: any = await stream.sendMail(m); raw = info.message.toString(); return info } }
  const sent = await transports.sendEmail(smtp, event, sender)
  assert.equal(sent.ok, true)
  assert.match(raw, /To: me@example.com/)
  assert.ok(!/^Bcc:/m.test(raw))

  const failing = { sendMail: async () => { throw new Error('535 auth failed') } }
  const bad = await transports.sendEmail(smtp, event, failing)
  assert.deepEqual([bad.ok, bad.error], [false, '535 auth failed'])
}

await testTransports()

const queue = await import('../services/notification-queue')

async function testDeliveryQueue() {
  const t0 = new Date('2026-09-28T08:00:00.000Z')
  const at = (ms: number) => new Date(t0.getTime() + ms)
  const event = { type: 'alert.raised' as const, severity: 'warning' as const, source: 's', target: 't', message: 'm', time: t0.toISOString() }

  // Pure planning.
  assert.equal(queue.planAfterAttempt(0, { ok: true }, t0).status, 'sent')
  const retry = queue.planAfterAttempt(0, { ok: false, error: 'x' }, t0)
  assert.deepEqual([retry.status, retry.attempts, retry.nextAttemptAt.getTime() - t0.getTime()], ['pending', 1, 2_000])
  assert.equal(queue.planAfterAttempt(1, { ok: false }, t0).nextAttemptAt.getTime() - t0.getTime(), 10_000)
  assert.equal(queue.planAfterAttempt(2, { ok: false, error: 'x' }, t0).status, 'failed')
  assert.equal(queue.rateLimitedUntil([at(-30_000)], 2, t0), null)
  assert.equal(queue.rateLimitedUntil([at(-30_000), at(-10_000)], 2, t0)?.getTime(), at(30_000).getTime())
  assert.equal(queue.rateLimitedUntil([at(-70_000), at(-10_000)], 2, t0), null)

  // Retries then failure, one attempt per tick.
  {
    const { store, rows } = memoryStore({ c: { enabled: true, rateLimitPerMinute: 10 } })
    await queue.enqueue(store, ['c'], event, t0)
    let calls = 0
    const deliver = async () => { calls++; return { ok: false, error: 'down' } }
    await queue.runDeliveryTick(store, deliver, t0)
    await queue.runDeliveryTick(store, deliver, at(1_000)) // not due yet
    await queue.runDeliveryTick(store, deliver, at(2_000))
    await queue.runDeliveryTick(store, deliver, at(12_000))
    assert.equal(calls, 3)
    assert.deepEqual([rows[0]!.status, rows[0]!.attempts, rows[0]!.error], ['failed', 3, 'down'])
  }

  // Crash recovery: a row left in "sending" is retried after restart.
  {
    const { store, rows } = memoryStore({ c: { enabled: true, rateLimitPerMinute: 10 } })
    await queue.enqueue(store, ['c'], event, t0)
    rows[0]!.status = 'sending'
    assert.equal(await store.resetSending(), 1)
    await queue.runDeliveryTick(store, async () => ({ ok: true }), t0)
    assert.equal(rows[0]!.status, 'sent')
  }

  // Rate limit inside a single tick: 12 rows, limit 10 -> 10 sent, 2 delayed.
  {
    const { store, rows } = memoryStore({ c: { enabled: true, rateLimitPerMinute: 10 } })
    for (let i = 0; i < 12; i++) await queue.enqueue(store, ['c'], event, t0)
    await queue.runDeliveryTick(store, async () => ({ ok: true }), t0)
    assert.equal(rows.filter(r => r.status === 'sent').length, 10)
    const delayed = rows.filter(r => r.status === 'pending')
    assert.equal(delayed.length, 2)
    assert.ok(delayed.every(r => r.nextAttemptAt.getTime() === at(60_000).getTime() && r.attempts === 0))
  }

  // Disabled / removed connectors fail their rows without sending.
  {
    const { store, rows } = memoryStore({ off: { enabled: false, rateLimitPerMinute: 10 } })
    await queue.enqueue(store, ['off', 'gone'], event, t0)
    let calls = 0
    await queue.runDeliveryTick(store, async () => { calls++; return { ok: true } }, t0)
    assert.equal(calls, 0)
    assert.deepEqual(rows.map(r => [r.status, r.error]), [['failed', 'connector disabled'], ['failed', 'connector removed']])
  }

  // Queue cap: the oldest pending rows are failed with "queue full".
  {
    const { store, rows } = memoryStore({ c: { enabled: true, rateLimitPerMinute: 10 } })
    for (let i = 0; i < queue.QUEUE_CAP + 2; i++) await queue.enqueue(store, ['c'], event, t0)
    assert.equal(await store.countPending(), queue.QUEUE_CAP)
    assert.deepEqual(rows.slice(0, 2).map(r => [r.status, r.error]), [['failed', 'queue full'], ['failed', 'queue full']])
  }

  // A throwing transport counts as a failed attempt.
  {
    const { store, rows } = memoryStore({ c: { enabled: true, rateLimitPerMinute: 10 } })
    await queue.enqueue(store, ['c'], event, t0)
    await queue.runDeliveryTick(store, async () => { throw new Error('boom') }, t0)
    assert.deepEqual([rows[0]!.status, rows[0]!.error], ['pending', 'boom'])
  }
}

await testDeliveryQueue()
