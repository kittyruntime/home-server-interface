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
