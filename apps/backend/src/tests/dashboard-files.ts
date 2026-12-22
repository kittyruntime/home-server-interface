import assert from 'node:assert/strict'
import './setup'

const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises')
const { join } = await import('node:path')
const { tmpdir } = await import('node:os')
const Fastify = (await import('fastify')).default
const { serveDashboard } = await import('../services/dashboard-files')

// The dashboard's files: the compressed variant the browser accepts, kept for
// good when the name carries a hash, checked on every visit otherwise.
async function testDashboardFiles() {
  const dir = await mkdtemp(join(tmpdir(), 'hsi-dashboard-test-'))
  await mkdir(join(dir, 'assets'))
  await writeFile(join(dir, 'index.html'), 'page')
  await writeFile(join(dir, 'assets/app-1234.js'), 'plain')
  await writeFile(join(dir, 'assets/app-1234.js.gz'), 'gzipped')
  await writeFile(join(dir, 'assets/app-1234.js.br'), 'brotli')
  await writeFile(join(dir, 'assets/font-1234.woff2'), 'font')
  const app = Fastify()
  serveDashboard(app, dir)
  const get = (url: string, encoding = '') => app.inject({ url, headers: encoding ? { 'accept-encoding': encoding } : {} })
  try {
    for (const [encoding, body, sent] of [['gzip, deflate', 'gzipped', 'gzip'], ['gzip, deflate, br', 'brotli', 'br'], ['', 'plain', undefined]] as const) {
      const r = await get('/assets/app-1234.js', encoding)
      assert.deepEqual([r.body, r.headers['content-encoding']], [body, sent])
      assert.match(String(r.headers['content-type']), /javascript/, 'the type is the script\'s, not the archive\'s')
      assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable')
      assert.equal(r.headers.vary, 'accept-encoding')
    }
    const font = await get('/assets/font-1234.woff2', 'gzip, br')
    assert.deepEqual([font.body, font.headers['content-encoding']], ['font', undefined], 'a file without a variant is sent as it is')
    for (const url of ['/', '/index.html', '/s/some-share']) {
      const r = await get(url, 'gzip')
      assert.deepEqual([r.statusCode, r.body, r.headers['cache-control']], [200, 'page', 'no-cache'], url)
    }
    const gone = await get('/assets/app-0000.js')
    assert.equal(gone.statusCode, 404, 'a file of another version is missing, not the page')
    assert.doesNotMatch(String(gone.headers['cache-control']), /immutable/)
  } finally {
    await app.close()
    await rm(dir, { recursive: true, force: true })
  }
}
await testDashboardFiles()
