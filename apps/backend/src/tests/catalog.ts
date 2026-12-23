import assert from 'node:assert/strict'
import './setup'

async function testOnlineCatalog() {
  const { readFileSync } = await import('node:fs')
  const crypto = await import('node:crypto')
  const cs = await import('../services/catalog-source')
  const demo = JSON.parse(readFileSync(new URL('./fixtures/catalog-app.json', import.meta.url), 'utf8'))
  const { MIN_CATALOG_VERSION: V } = await import('@app/app-catalog')
  const key = crypto.createPrivateKey(readFileSync(new URL('./fixtures/catalog-dev.key', import.meta.url)))
  const index = (version: number, apps: unknown[], schema = 1) => Buffer.from(JSON.stringify({ schema, version, generatedAt: '2026-11-04T12:00:00Z', apps }))
  const sign = (body: Buffer) => crypto.sign(null, body, key).toString('base64')
  const devPub = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString()
  const opts = { key: devPub }
  const app = (over: Record<string, unknown> = {}) => {
    return { ...demo, ...over }
  }

  // The development key is never trusted outside tests; the shipped key is.
  delete process.env.HSI_ALLOW_DEV_CATALOG_KEY
  assert.equal(cs.onlineCatalogTrusted(), true)
  assert.equal(cs.onlineCatalogTrusted(devPub), false)
  process.env.HSI_ALLOW_DEV_CATALOG_KEY = '1'
  assert.equal(cs.onlineCatalogTrusted(devPub), true)
  // An index signed with the development key never passes the shipped key.
  const devSigned = index(V + 1, [app()])
  assert.equal(cs.applyIndex(devSigned, sign(devSigned), 'v1.80.1'), 'the catalog signature does not match')

  cs.resetCatalogForTests()
  const good = index(V + 1, [app(), app({ id: 'newer', minHsiVersion: '9.0.0' }), app({ id: 'broken', image: 'x:latest' }), app({ id: 'noicon', icon: '<script>' })])
  // HSI ships no apps: none until a signed index applies.
  assert.equal(cs.catalogState().source, 'none')
  assert.deepEqual(cs.catalogApps(), [])
  assert.equal(cs.applyIndex(good, sign(Buffer.from('tampered')), 'v1.80.1', opts), 'the catalog signature does not match')
  assert.equal(cs.catalogState().source, 'none')
  assert.equal(cs.applyIndex(good, sign(good), 'v1.80.1', opts), null)
  const st = cs.catalogState()
  assert.equal(st.source, 'online')
  assert.deepEqual(cs.catalogApps().map(a => a.id), ['demo'])
  assert.deepEqual(st.skipped.map(x => x.id).sort(), ['broken', 'newer', 'noicon'])

  // An older index (a replay) never replaces the one in use.
  const old = index(V, [app({ id: 'old' })])
  assert.equal(cs.applyIndex(old, sign(old), 'v1.80.1', opts), null)
  assert.deepEqual(cs.catalogApps().map(a => a.id), ['demo'])
  // With no catalog yet, a signed index applies from this release's floor
  // up; an older one (a replay) never does.
  cs.resetCatalogForTests()
  assert.equal(cs.applyIndex(old, sign(old), 'v1.80.1', opts), null)
  assert.deepEqual(cs.catalogApps().map(a => a.id), ['old'])
  cs.resetCatalogForTests()
  const replay = index(V - 1, [app({ id: 'replayed' })])
  assert.equal(cs.applyIndex(replay, sign(replay), 'v1.80.1', opts), 'the catalog is older than this HSI release accepts')
  assert.deepEqual(cs.catalogApps(), [])
  // A newer index format is refused as a whole.
  const future = index(V + 9, [app()], 2)
  assert.throws(() => cs.applyIndex(future, sign(future), 'v1.80.1', opts), /format 2/)
  cs.resetCatalogForTests()
  delete process.env.HSI_ALLOW_DEV_CATALOG_KEY
}
await testOnlineCatalog()

async function testCatalogWidgets() {
  const { readFileSync } = await import('node:fs')
  const { parseCatalogIndex } = await import('@app/app-catalog')
  const demo = JSON.parse(readFileSync(new URL('./fixtures/catalog-app.json', import.meta.url), 'utf8'))
  const widget = { id: 'sessions', name: 'Demo: sessions', hint: 'Make an API key.', path: '/api/sessions', header: { name: 'X-Api-Key' }, intervalSec: 60,
    widget: { display: 'number', value: 'count($1)', format: 'number' }, translations: { fr: { name: 'Demo : sessions', hint: 'Cr\u00e9ez une cl\u00e9.' } } }
  const index = (widgets: unknown) => JSON.stringify({ schema: 1, version: 202612010000, generatedAt: '2026-12-01T00:00:00Z', apps: [demo], widgets })
  // Kept for an app of the catalog; an unknown app's and an invalid list are dropped, the app stays.
  let parsed = parseCatalogIndex(index({ demo: [widget], ghost: [widget] }), 'v1.99.0')
  assert.deepEqual(Object.keys(parsed.widgets), ['demo'])
  assert.equal(parsed.widgets.demo![0]!.translations!.fr!.name, 'Demo : sessions')
  parsed = parseCatalogIndex(index({ demo: [{ ...widget, path: 'no-slash' }] }), 'v1.99.0')
  assert.deepEqual(parsed.widgets, {})
  assert.equal(parsed.apps.length, 1)
  // An index without widgets (every one before them) still reads.
  assert.deepEqual(parseCatalogIndex(index(undefined), 'v1.99.0').widgets, {})
}
await testCatalogWidgets()

// Catalogs an administrator adds: the public format, from another address.
async function testExternalCatalogs() {
  const { readFileSync } = await import('node:fs')
  const { createServer } = await import('node:http')
  const crypto = await import('node:crypto')
  const cs = await import('../services/catalog-source')
  const { catalogRouter } = await import('../trpc/routers/catalog')
  const demo = JSON.parse(readFileSync(new URL('./fixtures/catalog-app.json', import.meta.url), 'utf8'))
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const base64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

  assert.equal(cs.catalogUrl('https://github.com/me/my-apps'), 'https://github.com/me/my-apps/releases/latest/download/catalog.json')
  assert.equal(cs.catalogUrl('https://github.com/me/my-apps.git/'), 'https://github.com/me/my-apps/releases/latest/download/catalog.json')
  assert.equal(cs.catalogUrl('https://apps.example.com/hsi/'), 'https://apps.example.com/hsi/catalog.json')
  assert.equal(cs.catalogUrl('https://apps.example.com/list.json?v=1'), 'https://apps.example.com/list.json?v=1')
  for (const bad of ['ftp://example.com', 'file:///etc/passwd', 'https://me:secret@example.com']) assert.throws(() => cs.catalogUrl(bad), /address/)
  assert.equal(cs.catalogKey(base64), pem)
  assert.equal(cs.catalogKey(pem), pem)
  assert.equal(cs.catalogKey('  '), '')
  assert.throws(() => cs.catalogKey('hello'), /ed25519/)
  assert.throws(() => cs.catalogKey(crypto.generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()), /ed25519/)
  assert.equal(cs.catalogSlug('  E\u0301quipe Web & Co  '), 'equipe-web-co')

  // A small web server, as someone would host one.
  let version = 5, apps: unknown[] = [{ ...demo, id: 'wiki', name: 'Wiki' }], signer = privateKey, down = false
  const server = createServer((req, res) => {
    const body = Buffer.from(JSON.stringify({ schema: 1, version, generatedAt: '2026-12-23T10:00:00Z', apps }))
    if (down) { res.statusCode = 503; res.end(); return }
    res.end(req.url!.endsWith('.sig') ? crypto.sign(null, body, signer).toString('base64') : body)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/apps`

  const rows: any[] = []
  const versions = new Map<string, bigint>()
  const prisma = { auditLog: { create: async () => ({}) }, catalogSource: {
    create: async ({ data }: any) => { rows.push(data) }, deleteMany: async ({ where }: any) => { rows.splice(rows.findIndex(r => r.id === where.id), 1) }, findMany: async () => rows }, catalogVersion: {
    upsert: async ({ create }: any) => { versions.set(create.id, create.version) }, deleteMany: async ({ where }: any) => { versions.delete(where.id) },
    findMany: async () => [...versions].map(([id, version]) => ({ id, version })) } }
  const as = (isAdmin: boolean) => catalogRouter.createCaller({ audit: {}, user: { userId: 'u', isAdmin, capabilities: [] }, prisma, req: { ip: '127.0.0.1', headers: {} } } as any)
  const add = (over: object = {}) => as(true).addCatalog({ name: 'My team', url, publicKey: pem, ...over })
  const refused = (re: RegExp) => (e: any) => e.code === 'BAD_REQUEST' && re.test(e.message)
  try {
    cs.resetCatalogForTests()
    await assert.rejects(() => as(false).addCatalog({ name: 'x', url, publicKey: pem }), (e: any) => e.code === 'FORBIDDEN')
    await assert.rejects(() => add({ publicKey: '' }), refused(/must be signed/))
    await assert.rejects(() => add({ publicKey: crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString() }), refused(/signature does not match/))
    await assert.rejects(() => add({ url: 'http://127.0.0.1:1/' }), refused(/cannot be reached/))
    await assert.rejects(() => add({ url: 'https://github.com/kittyruntime/home-server-interface-apps' }), refused(/public catalog/))
    assert.deepEqual([rows, cs.catalogApps()], [[], []], 'a catalog that cannot be read is not kept')

    // Twice at once: one is kept with its apps, the other refused.
    const both = await Promise.allSettled([add(), add()])
    assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected'])
    assert.equal(rows.length, 1)
    const [added] = (both[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof add>>>).value
    assert.deepEqual([added!.id, added!.apps, added!.signed, added!.error], ['my-team', 1, true, null])
    assert.equal('publicKey' in added!, false)
    // Its apps carry its id, so none passes for one of the public catalog.
    assert.deepEqual(cs.catalogApps().map(a => a.id), ['my-team/wiki'])
    assert.equal(cs.catalogNameOf('my-team/wiki'), 'My team')
    assert.deepEqual(cs.publicCatalogApps(), [], 'telemetry never names them')
    assert.equal((await as(true).get({ id: 'my-team/wiki' })).catalog, 'My team')
    await assert.rejects(() => add(), refused(/name already exists/))
    await assert.rejects(() => add({ name: 'Other' }), refused(/already there/))

    // A newer index applies, an older one does not, and a failure keeps what is there.
    const again = () => cs.refreshCatalog('v1.104.1', 'http://127.0.0.1:1/none')
    version = 6; apps = [...apps, { ...demo, id: 'chat', name: 'Chat' }]
    await again()
    assert.equal(cs.catalogApps().length, 2)
    version = 4; apps = []
    await again()
    assert.equal(cs.catalogApps().length, 2)
    version = 7; signer = crypto.generateKeyPairSync('ed25519').privateKey
    await again()
    assert.match(cs.externalCatalogs()[0]!.error!, /signature does not match/)
    down = true
    await again()
    assert.match(cs.externalCatalogs()[0]!.error!, /503/)
    assert.equal(cs.catalogApps().length, 2)
    assert.equal(cs.catalogState().source, 'none', 'the public catalog stands apart')

    // Read back from the database at start; gone with its apps once removed.
    cs.resetCatalogForTests()
    await cs.loadCatalogSources(prisma as any)
    down = false; signer = privateKey; version = 5
    await again()
    assert.deepEqual([cs.catalogApps(), versions.get('my-team')], [[], 6n], 'an older index stays out after a restart')
    assert.match(cs.externalCatalogs()[0]!.error!, /older than the one already read/)
    version = 8; apps = [{ ...demo, id: 'wiki', name: 'Wiki' }]
    await again()
    assert.deepEqual(cs.catalogApps().map(a => a.id), ['my-team/wiki'])
    assert.equal((await as(false).source() as any).others, undefined, 'only administrators see where they come from')
    assert.deepEqual(await as(true).removeCatalog({ id: 'my-team' }), [])
    assert.deepEqual([rows, cs.catalogApps(), versions.size], [[], [], 0])

    // Unsigned: no request ever leaves HTTPS. And no answer fills the memory.
    const real = globalThis.fetch, asked: string[] = []
    let pulled = 0
    try {
      globalThis.fetch = (async (u: string) => {
        asked.push(u)
        if (u.includes('loop')) return new Response(null, { status: 302, headers: { location: u } })
        if (u.includes('away')) return new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/catalog.json' } })
        return new Response(new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024 * 1024)) } }))
      }) as typeof fetch
      await assert.rejects(() => add({ url: 'https://example.com/away', publicKey: '' }), refused(/leads out of HTTPS/))
      assert.deepEqual(asked, ['https://example.com/away/catalog.json'])
      await assert.rejects(() => add({ url: 'https://example.com/loop', publicKey: '' }), refused(/redirects too many times/))
      await assert.rejects(() => add({ url: 'https://example.com/huge', publicKey: '' }), refused(/too large/))
      assert.ok(pulled < 12, `stopped after ${pulled} MB`)
    } finally { globalThis.fetch = real }
  } finally {
    server.close()
    cs.resetCatalogForTests()
  }
}
await testExternalCatalogs()
