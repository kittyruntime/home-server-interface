import assert from 'node:assert/strict'
import './setup'

const trpcIndex = await import('../trpc/index')

// Managed HTTPS (#12).
// Test-only key pair, never used outside these tests.
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUYOYhYMFkeUQ4Q0RAOxzcirSBGd4wCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTAxNDEzMDM1OFoXDTM2MTAxMTEz
MDM1OFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEO61g4E1kPxzkYles/Js58BNL6D++FdxzN32eC1CeLwE4SZ6dSZOQBfng
2Q4ulWnJxZH65n4SjI7KsG6NTa0Cj6NvMG0wHQYDVR0OBBYEFF2Up4Mneb62+Pmf
npDkGffZTDoxMB8GA1UdIwQYMBaAFF2Up4Mneb62+PmfnpDkGffZTDoxMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIHC2KUdsFgH6A8onVhA2bifp3IDGx5pvgBOtCK3fg7+nAiBpcyVU
IlIl41q/2OQeuSAbRKDFcYoIFNetFDA1jctRyw==
-----END CERTIFICATE-----
`
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQggi4rInQMsiWd8By9
FJ/Nak9dGdfXr0TXFwA1rVZNH5GhRANCAAQ7rWDgTWQ/HORiV6z8mznwE0voP74V
3HM3fZ4LUJ4vAThJnp1Jk5AF+eDZDi6VacnFkfrmfhKMjsqwbo1NrQKP
-----END PRIVATE KEY-----
`
const OTHER_KEY = `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIHDWM87Uu2frcOKM/mMp+AVB7PYi1b1sR20w1VpJEaYSoAoGCCqGSM49
AwEHoUQDQgAEwZRhsEXXLd5KSUBLLexn+5yiixhu8Lisn1PftvzixBfJW6vjeUjl
piEfWidfWTtJSQtgpTmXhjxqbn4ztXeXqg==
-----END EC PRIVATE KEY-----
`

async function testManagedHttps() {
  const tc = await import('../services/tls-config')
  const ts = await import('../services/tls-server')
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'hsi-tls-'))

  // Missing file: plain HTTP as before.
  assert.deepEqual(tc.readTlsConfig(dir, 9001), { mode: 'off', port: 9001, standardPorts: false, trustedProxies: [] })
  await writeFile(join(dir, 'tls.json'), JSON.stringify({ mode: 'proxy', port: 9001, standardPorts: false, trustedProxies: ['172.17.0.0/16', '10.0.0.5'] }))
  const trust = tc.trustProxyFn(tc.readTlsConfig(dir))
  assert.equal(trust('127.0.0.1'), true)
  assert.equal(trust('172.17.3.4'), true)
  assert.equal(trust('10.0.0.5'), true)
  assert.equal(trust('10.0.0.6'), false)
  await writeFile(join(dir, 'tls.json'), '{not json')
  assert.equal(tc.readTlsConfig(dir).mode, 'off', 'a broken file never locks the admin out')

  // Redirects keep the host, the port and the path.
  assert.equal(ts.redirectLocation('192.168.1.48:9001', '/files?x=1', 9001, 9001), 'https://192.168.1.48:9001/files?x=1')
  assert.equal(ts.redirectLocation('nas', '/', 80, 443), 'https://nas/')
  assert.equal(ts.redirectLocation('nas:80', '/s/abc', 80, 443), 'https://nas/s/abc')
  assert.equal(ts.redirectLocation('[::1]:9001', '/', 9001, 9001), 'https://[::1]:9001/')
  assert.equal(ts.redirectLocation(undefined, '/', 9001, 9001), null)

  // A missing or mismatched certificate is not loaded.
  assert.equal(ts.loadContext(dir), null)
  await writeFile(join(dir, 'server.crt'), TEST_CERT)
  await writeFile(join(dir, 'server.key'), OTHER_KEY)
  assert.equal(ts.loadContext(dir), null, 'a key that does not match is refused')
  await writeFile(join(dir, 'server.key'), TEST_KEY)
  assert.ok(ts.loadContext(dir))

  // End to end: one port, TLS served, plain HTTP redirected.
  const { buildApp } = await import('../app')
  const ctx = ts.loadContext(dir)!
  const app = buildApp({ https: ctx })
  await app.ready()
  const servers = await ts.startHttps(app, app.server as any, { mode: 'local', port: 0, standardPorts: false, trustedProxies: [] }, dir, app.log)
  const port = (servers[0]!.address() as any).port
  const plain = await fetch(`http://127.0.0.1:${port}/health`, { redirect: 'manual' })
  assert.equal(plain.status, 308)
  assert.equal(plain.headers.get('location'), `https://127.0.0.1:${port}/health`)
  // Over TLS, the public authority download (/health would answer 503 here:
  // no worker in tests).
  const https = await import('node:https')
  const get = (path: string) => new Promise<{ status: number; type: string; disposition: string; body: string }>((resolve, reject) => {
    https.get({ host: '127.0.0.1', port, path, ca: TEST_CERT }, r => {
      let body = ''
      r.setEncoding('utf8').on('data', c => { body += c }).on('end', () => resolve({
        status: r.statusCode ?? 0, type: String(r.headers['content-type'] ?? ''), disposition: String(r.headers['content-disposition'] ?? ''), body,
      }))
    }).on('error', reject)
  })
  const previousTlsDir = process.env.HSI_TLS_DIR
  process.env.HSI_TLS_DIR = dir
  try {
    assert.equal((await get('/ca.crt')).status, 404, 'no authority yet')
    await writeFile(join(dir, 'ca.crt'), TEST_CERT)
    const ca = await get('/ca.crt')
    assert.equal(ca.status, 200)
    assert.equal(ca.type, 'application/x-x509-ca-cert')
    assert.equal(ca.disposition, 'attachment; filename="hsi-authority.crt"')
    assert.equal(ca.body, TEST_CERT)
  } finally {
    if (previousTlsDir === undefined) delete process.env.HSI_TLS_DIR
    else process.env.HSI_TLS_DIR = previousTlsDir
  }
  assert.equal((app.server as any).requestTimeout, 0, 'uploads and log streams are not cut by the HTTPS server')
  for (const s of servers) s.close()

  // A taken standard port is logged, never fatal: the HSI port keeps serving.
  const net = await import('node:net')
  const held = net.createServer()
  await new Promise<void>(r => held.listen(0, '0.0.0.0', () => r()))
  const heldPort = (held.address() as any).port
  const errors: string[] = []
  const fakeLog: any = { ...app.log, error: (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }, info: () => {}, warn: () => {} }
  const partial = await ts.startHttps(app, app.server as any, { mode: 'local', port: 0, standardPorts: true, trustedProxies: [] }, dir, fakeLog,
    { standardPortNumbers: { https: heldPort, http: 0 } })
  assert.equal(partial.length, 2, 'the main listener and the free standard port')
  assert.equal(errors.length, 1, 'the taken port is logged')
  const mainPort = (partial[0]!.address() as any).port
  assert.equal((await fetch(`http://127.0.0.1:${mainPort}/x`, { redirect: 'manual' })).status, 308)
  const httpPort = (partial[1]!.address() as any).port
  const toStd = await fetch(`http://127.0.0.1:${httpPort}/x`, { redirect: 'manual' })
  assert.equal(toStd.headers.get('location'), `https://127.0.0.1:${heldPort}/x`, 'the plain standard port redirects to the HTTPS one')
  for (const s of partial) s.close()
  held.close()

  // A peer that connects and sends nothing is dropped after the idle timeout.
  const idle = await ts.startHttps(app, app.server as any, { mode: 'local', port: 0, standardPorts: false, trustedProxies: [] }, dir, app.log, { idleTimeoutMs: 100 })
  const idlePort = (idle[0]!.address() as any).port
  const closedInTime = await new Promise<boolean>(resolve => {
    const c = net.connect(idlePort, '127.0.0.1')
    const t = setTimeout(() => { c.destroy(); resolve(false) }, 3000)
    c.on('close', () => { clearTimeout(t); resolve(true) })
    c.on('error', () => {})
  })
  assert.equal(closedInTime, true, 'an idle connection is closed')
  for (const s of idle) s.close()

  await app.close()
  const { rm } = await import('node:fs/promises')
  await rm(dir, { recursive: true, force: true })
}

await testManagedHttps()

async function testCertificateFallbackAndHotReload() {
  const ts = await import('../services/tls-server')
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'hsi-tls-fallback-'))
  const quiet: any = { error: () => {}, info: () => {}, warn: () => {} }

  // Start-up: a broken local pair makes the backend ask the worker (force) and
  // use the certificate it issued.
  await writeFile(join(dir, 'tls.json'), JSON.stringify({ mode: 'local', port: 9001, standardPorts: false, trustedProxies: [] }))
  await writeFile(join(dir, 'server.crt'), TEST_CERT)
  await writeFile(join(dir, 'server.key'), OTHER_KEY)
  const asked: unknown[][] = []
  const fixed = await ts.resolveCertificate({ mode: 'local', port: 9001, standardPorts: false, trustedProxies: [] }, {
    dir, port: 9001, log: quiet,
    request: async (...a: unknown[]) => { asked.push(a); await writeFile(join(dir, 'server.key'), TEST_KEY); return { renewed: true } },
  })
  assert.deepEqual(asked.map(a => [a[0], a[1]]), [['root.tls.issue', { force: true }]], 'the worker is asked with force')
  assert.ok(fixed.ctx, 'the reissued certificate is used')
  assert.equal(fixed.ctx!.key.toString(), TEST_KEY)
  assert.equal(fixed.lost, null)
  assert.equal(ts.certificateLostEvent(fixed.lost, new Date()), null, 'nothing to report')

  // An imported certificate that cannot be loaded: the worker switches to local.
  await writeFile(join(dir, 'tls.json'), JSON.stringify({ mode: 'imported', port: 9001, standardPorts: false, trustedProxies: [] }))
  await writeFile(join(dir, 'server.key'), OTHER_KEY)
  const switched = await ts.resolveCertificate({ mode: 'imported', port: 9001, standardPorts: false, trustedProxies: [] }, {
    dir, port: 9001, log: quiet,
    request: async () => {
      await writeFile(join(dir, 'tls.json'), JSON.stringify({ mode: 'local', port: 9001, standardPorts: false, trustedProxies: [] }))
      await writeFile(join(dir, 'server.key'), TEST_KEY)
      return { renewed: true }
    },
  })
  assert.equal(switched.cfg.mode, 'local')
  assert.ok(switched.ctx)
  assert.equal(switched.lost, 'imported')
  assert.match(ts.certificateLostEvent('imported', new Date())!.message, /local authority/)

  // Still broken after the worker's answer (or no answer): plain HTTP and an alert.
  await writeFile(join(dir, 'server.key'), OTHER_KEY)
  const broken = await ts.resolveCertificate({ mode: 'local', port: 9001, standardPorts: false, trustedProxies: [] }, {
    dir, port: 9001, log: quiet, request: async () => { throw new Error('no worker') },
  })
  assert.equal(broken.ctx, null, 'plain HTTP')
  assert.equal(broken.lost, 'all')
  const alert = ts.certificateLostEvent('all', new Date('2026-10-14T00:00:00Z'))!
  assert.equal(alert.type, 'alert.raised')
  assert.equal(alert.severity, 'critical')
  assert.equal(alert.source, 'system.tls')
  assert.match(alert.message, /plain HTTP/)
  assert.equal(alert.time, '2026-10-14T00:00:00.000Z')

  // Hot reload: a mismatched pair keeps the current context and logs an
  // error; a valid pair is loaded.
  const contexts: unknown[] = []
  const errors: string[] = []
  const log: any = { error: (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }, info: () => {}, warn: () => {} }
  const server: any = { setSecureContext: (c: unknown) => { contexts.push(c) } }
  await writeFile(join(dir, 'server.key'), TEST_KEY)
  const watcher = ts.watchCertificate(server, dir, log, 50)
  const settle = () => new Promise(r => setTimeout(r, 300))
  try {
    await writeFile(join(dir, 'server.key'), OTHER_KEY)
    await settle()
    assert.equal(contexts.length, 0, 'a mismatched pair is not loaded')
    assert.ok(errors.some(e => /cannot be loaded/.test(e)), 'the refusal is logged')
    await writeFile(join(dir, 'server.key'), TEST_KEY)
    await settle()
    assert.equal(contexts.length, 1, 'a valid pair is loaded')
  } finally {
    watcher.close()
  }
  await rm(dir, { recursive: true, force: true })
}

await testCertificateFallbackAndHotReload()

async function testTlsWatchAndOps() {
  const tw = await import('../services/tls-watch')
  const now = new Date('2026-10-13T00:00:00Z')
  const day = 24 * 3600_000
  assert.equal(tw.expiryNotice(new Date(now.getTime() + 60 * day), now, null), null)
  const n30 = tw.expiryNotice(new Date(now.getTime() + 20 * day), now, null)
  assert.equal(n30?.threshold, 30)
  assert.equal(n30?.event.severity, 'warning')
  assert.match(n30!.event.message, /expires in 20 days/)
  assert.equal(tw.expiryNotice(new Date(now.getTime() + 20 * day), now, 30), null, 'notified once per threshold')
  assert.equal(tw.expiryNotice(new Date(now.getTime() + 5 * day), now, 30)?.threshold, 7)
  const gone = tw.expiryNotice(new Date(now.getTime() - day), now, 7)
  assert.equal(gone?.threshold, 0)
  assert.equal(gone?.event.severity, 'critical')

  const sp = await import('../services/storage-plan')
  for (const op of ['tls.enable', 'tls.useLocal', 'tls.import', 'tls.proxy', 'tls.standardPorts', 'proxy.enable', 'proxy.disable', 'proxy.settings']) assert.ok((sp.PLAN_OPS as readonly string[]).includes(op), op)

  // The private key of an imported certificate never reaches the audit log.
  const audited = JSON.stringify(trpcIndex.redactForAudit({ op: 'tls.import', input: { cert: 'CERT', key: 'PRIVATE' }, fingerprint: 'x' }))
  assert.ok(!audited.includes('PRIVATE'))
  const combined = '-----BEGIN CERTIFICATE-----\nCERTBODY\n-----END CERTIFICATE-----\n-----BEGIN ENCRYPTED PRIVATE KEY-----\nKEYBASE64LINE\n-----END ENCRYPTED PRIVATE KEY-----\n'
  const red = JSON.stringify(trpcIndex.redactForAudit({ op: 'tls.import', input: { cert: combined, key: '' } }))
  assert.ok(!red.includes('PRIVATE KEY-----') && !red.includes('KEYBASE64LINE'))
  assert.ok(red.includes('[REDACTED PRIVATE KEY]') && red.includes('CERTBODY'))
  const truncated = '-----BEGIN CERTIFICATE-----\nCERTBODY\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nTRUNCKEYLINE1\nTRUNCKEYLINE2\n'
  const redT = JSON.stringify(trpcIndex.redactForAudit({ cert: truncated }))
  assert.ok(!redT.includes('TRUNCKEYLINE') && redT.includes('[REDACTED PRIVATE KEY]') && redT.includes('CERTBODY'))
  const plain = '-----BEGIN CERTIFICATE-----\nCERTBODY\n-----END CERTIFICATE-----\n'
  assert.equal((trpcIndex.redactForAudit({ cert: plain }) as { cert: string }).cert, plain)

  // The expiry dedup restarts when the certificate is replaced.
  const s1 = tw.nextNotice({ fingerprint: null, last: null }, { fingerprint: 'A', notAfter: new Date(now.getTime() + 20 * day) }, now)
  assert.equal(s1.notice?.threshold, 30)
  const s2 = tw.nextNotice(s1.state, { fingerprint: 'A', notAfter: new Date(now.getTime() + 20 * day) }, now)
  assert.equal(s2.notice, null)
  const s3 = tw.nextNotice(s2.state, { fingerprint: 'B', notAfter: new Date(now.getTime() + 20 * day) }, now)
  assert.equal(s3.notice?.threshold, 30)
}

await testTlsWatchAndOps()

async function testLongTrpcBatchPathsStillRoute() {
  const { buildApp } = await import('../app')
  const app = await buildApp()
  await app.ready()
  try {
    const names = ['notifications.list', 'tls.status', 'system.metrics', 'container.app.list', 'alert.list', 'update.status', 'user.preferences']
    const path = `/trpc/${names.join(',')}`
    assert.ok(path.length > 100)
    const res = await app.inject({ method: 'GET', url: `${path}?batch=1&input=%7B%7D` })
    assert.match(String(res.headers['content-type']), /application\/json/)
    const body = JSON.parse(res.body)
    assert.ok(Array.isArray(body))
    assert.equal(body.length, names.length)
  } finally {
    await app.close()
  }
}

await testLongTrpcBatchPathsStillRoute()
