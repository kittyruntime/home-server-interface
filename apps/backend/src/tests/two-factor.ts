import assert from 'node:assert/strict'
import './setup'

const wp = await import('../services/web-push')

function testWebPush() {
  // Only the browsers' push services: the server never posts to another host.
  for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/QK', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
    assert.equal(wp.pushEndpointAllowed(ok), true, ok)
  }
  for (const bad of ['http://fcm.googleapis.com/x', 'https://192.168.1.1/x', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example/x', 'https://localhost/x', 'not a url', 'https://user@fcm.googleapis.com/x']) {
    assert.equal(wp.pushEndpointAllowed(bad), false, bad)
  }
  // What the phone shows: a short title by kind, the message, where a tap leads.
  assert.deepEqual(wp.pushPayload({ severity: 'critical', source: 'storage.raid', target: 'md0', message: '1/2 devices active', eventType: 'alert.raised' }),
    { title: 'Critical alert: md0', body: '1/2 devices active', url: '/?app=activity', tag: 'storage.raid:md0' })
  assert.equal(wp.pushPayload({ severity: 'warning', source: 's', target: 't', message: 'm', eventType: 'alert.cleared' }).title, 'Resolved: t')
  assert.deepEqual(wp.pushPayload({ severity: 'info', source: 'fs.copy', target: 'photos', message: '', eventType: 'task.completed', link: '/srv/photos' }),
    { title: 'Finished: photos', body: 'fs.copy', url: '/?app=activity', tag: 'fs.copy:photos' })
  assert.equal(wp.pushPayload({ severity: 'warning', source: 'fs.copy', target: 'x', message: 'disk full', eventType: 'task.failed' }).title, 'Failed: x')
  assert.ok(wp.pushPayload({ severity: 'warning', source: 's', target: 't', message: 'x'.repeat(2000), eventType: 'alert.raised' }).body.length <= 300)
}
testWebPush()

const { rankFound } = await import('../services/search-rank')

function testRankFound() {
  const f = (path: string) => ({ path, name: path.split('/').pop()!, isDir: false, size: 0, placeId: 'p', placeName: 'P' })
  const out = rankFound('report', [f('/a/old-report.pdf'), f('/a/annual report.txt'), f('/b/reports-2026.ods'), f('/c/report.pdf'), f('/c/report'), f('/d/myreport.txt')])
  assert.deepEqual(out.map(r => r.path), ['/c/report', '/c/report.pdf', '/b/reports-2026.ods', '/a/old-report.pdf', '/a/annual report.txt', '/d/myreport.txt'])
  assert.equal(rankFound('x', Array.from({ length: 50 }, (_, i) => f(`/x${i}`)), 30).length, 30)
}
testRankFound()
const totp = await import('../services/totp')

function testTotp() {
  // RFC 6238, appendix B (SHA-1, the 20-byte ASCII secret), last 6 digits.
  const key = Buffer.from('12345678901234567890')
  assert.equal(totp.totpAt(key, 59_000), '287082')
  assert.equal(totp.totpAt(key, 1_111_111_109_000), '081804')
  assert.equal(totp.totpAt(key, 2_000_000_000_000), '279037')
  // Base32 round trip, as authenticator apps read it.
  assert.equal(totp.base32Encode(key), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  assert.deepEqual(totp.base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq'), key)
  // A code from the step before or after is accepted; never one twice.
  const now = 1_111_111_109_000
  const step = Math.floor(now / 30_000)
  assert.equal(totp.matchTotp(key, '081804', now, null), step)
  assert.equal(totp.matchTotp(key, totp.totpAt(key, now - 30_000), now, null), step - 1)
  assert.equal(totp.matchTotp(key, totp.totpAt(key, now + 30_000), now, null), step + 1)
  assert.equal(totp.matchTotp(key, totp.totpAt(key, now - 60_000), now, null), null)
  assert.equal(totp.matchTotp(key, '081804', now, step), null)
  assert.equal(totp.matchTotp(key, ' 081 804 ', now, null), step)
  assert.equal(totp.matchTotp(key, '08180', now, null), null)
  // The URI an authenticator app scans.
  assert.equal(totp.otpauthUri('HSI (nas)', 'alice', 'ABC'), 'otpauth://totp/HSI%20(nas):alice?secret=ABC&issuer=HSI%20(nas)&algorithm=SHA1&digits=6&period=30')
  // Recovery codes: 10, readable, matched whatever their case and dashes.
  const codes = totp.newRecoveryCodes()
  assert.equal(codes.length, 10)
  assert.equal(new Set(codes).size, 10)
  for (const c of codes) assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/)
  assert.equal(totp.hashRecoveryCode(codes[0]!.toUpperCase().replace('-', ' ')), totp.hashRecoveryCode(codes[0]!))
  assert.equal(totp.newTotpSecret().length, 32)
}
testTotp()

const twoFactor = await import('../services/two-factor')

async function testTwoFactor() {
  process.env.HSI_SECRETS_KEY = 'a'.repeat(64)
  type R = { userId: string; secret: string; enabledAt: Date | null; lastStep: number | null; recoveryCodes: string }
  const rows = new Map<string, R>()
  const matches = (r: R, w: Record<string, unknown>) => Object.entries(w).every(([k, v]) => {
    if (k === 'userId') return r.userId === v
    const cur = (r as Record<string, unknown>)[k]
    if (v && typeof v === 'object' && 'lt' in v) return cur != null && (cur as number) < (v as { lt: number }).lt
    return cur === v
  })
  const db: import('../services/two-factor').TwoFactorStore = { userTwoFactor: {
    findUnique: async ({ where }) => rows.get(where.userId) ?? null,
    upsert: async ({ where, create, update }) => { rows.set(where.userId, { ...(rows.get(where.userId) ?? create), ...update } as R) },
    update: async ({ where, data }) => { rows.set(where.userId, { ...rows.get(where.userId)!, ...data }) },
    updateMany: async ({ where, data }) => {
      const r = rows.get(where.userId)
      if (!r || !matches(r, where)) return { count: 0 }
      rows.set(where.userId, { ...r, ...data })
      return { count: 1 }
    },
    deleteMany: async ({ where }) => { rows.delete(where.userId) },
  } }
  const { secret, uri } = await twoFactor.startEnrollment(db, 'u1', 'alice', 'nas')
  assert.match(uri, /^otpauth:\/\/totp\/HSI%20\(nas\):alice\?secret=/)
  assert.notEqual(rows.get('u1')!.secret, secret) // stored encrypted
  assert.equal(await twoFactor.twoFactorEnabled(db, 'u1'), false)
  const key = totp.base32Decode(secret)
  const t0 = 1_800_000_000_000
  await assert.rejects(twoFactor.confirmEnrollment(db, 'u1', '000000', t0))
  const codes = await twoFactor.confirmEnrollment(db, 'u1', totp.totpAt(key, t0), t0)
  assert.equal(codes.length, 10)
  assert.equal(await twoFactor.twoFactorEnabled(db, 'u1'), true)
  await assert.rejects(twoFactor.startEnrollment(db, 'u1', 'alice', 'nas'))
  // The code that confirmed it does not sign in; the next one does, once.
  assert.equal(await twoFactor.verifyCode(db, 'u1', totp.totpAt(key, t0), t0), false)
  const t1 = t0 + 30_000
  assert.equal(await twoFactor.verifyCode(db, 'u1', totp.totpAt(key, t1), t1), true)
  assert.equal(await twoFactor.verifyCode(db, 'u1', totp.totpAt(key, t1), t1), false)
  // A recovery code works once, in any case.
  assert.equal(await twoFactor.verifyCode(db, 'u1', codes[3]!.toUpperCase(), t1), true)
  assert.equal(await twoFactor.verifyCode(db, 'u1', codes[3]!, t1), false)
  assert.equal((await twoFactor.twoFactorStatus(db, 'u1')).recoveryLeft, 9)
  assert.equal(await twoFactor.verifyCode(db, 'u1', 'nonsense', t1), false)
  // New recovery codes replace the old ones.
  const fresh = await twoFactor.regenerateRecoveryCodes(db, 'u1')
  assert.equal(await twoFactor.verifyCode(db, 'u1', codes[0]!, t1), false)
  assert.equal(await twoFactor.verifyCode(db, 'u1', fresh[0]!, t1), true)
  // Another secrets key: the app's codes stop, the recovery codes still work.
  process.env.HSI_SECRETS_KEY = 'b'.repeat(64)
  const t2 = t1 + 60_000
  assert.equal(await twoFactor.verifyCode(db, 'u1', totp.totpAt(key, t2), t2), false)
  assert.equal(await twoFactor.verifyCode(db, 'u1', fresh[1]!, t2), true)
  process.env.HSI_SECRETS_KEY = 'a'.repeat(64)
  await twoFactor.disableTwoFactor(db, 'u1')
  assert.equal(await twoFactor.twoFactorEnabled(db, 'u1'), false)

  // Tickets: 5 tries, 5 minutes.
  const ticket = twoFactor.createTicket('u2', t0)
  for (let i = 0; i < 5; i++) assert.equal(twoFactor.takeTicketTry(ticket, t0), 'u2')
  assert.equal(twoFactor.takeTicketTry(ticket, t0), null)
  // A new ticket replaces the account's previous one.
  const first = twoFactor.createTicket('u3', t0)
  const second = twoFactor.createTicket('u3', t0)
  assert.equal(twoFactor.takeTicketTry(first, t0), null)
  assert.equal(twoFactor.takeTicketTry(second, t0), 'u3')
  const late = twoFactor.createTicket('u2', t0)
  assert.equal(twoFactor.takeTicketTry(late, t0 + 5 * 60_000), null)
  assert.equal(twoFactor.takeTicketTry('made-up', t0), null)
  delete process.env.HSI_SECRETS_KEY
}
await testTwoFactor()
