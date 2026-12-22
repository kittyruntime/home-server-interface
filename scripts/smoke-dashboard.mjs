// Opens the built dashboard in Chrome: the sign-in page and the overview must
// show, and every script must load, without an error. The unit tests never run
// the bundle, so a build that breaks at startup would pass them all.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

const DIST = 'apps/dashboard/dist'
const chromePath = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => p && existsSync(p))
if (!chromePath) {
  // The bundle is the same on every architecture, and Google ships no Chrome
  // for Linux on arm64: the amd64 jobs are the ones that must run this.
  if (process.env.CI && process.arch === 'x64') throw new Error('Chrome is missing: set CHROME_PATH')
  console.log('Dashboard smoke test skipped: no Chrome (set CHROME_PATH to run it)')
  process.exit(0)
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }
// Read ahead, by address: a request never names a file to open.
const assets = readdirSync(join(DIST, 'assets'))
const files = new Map(assets.map(name => [`/assets/${name}`, { type: TYPES[extname(name)] ?? 'application/octet-stream', body: readFileSync(join(DIST, 'assets', name)) }]))
const index = { type: TYPES['.html'], body: readFileSync(join(DIST, 'index.html')) }
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname
  // No backend: the pages must show without one.
  if (path.startsWith('/trpc')) return res.writeHead(503).end('{}')
  const file = files.get(path) ?? (path.startsWith('/assets/') ? undefined : index)
  if (!file) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': file.type }).end(file.body)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

const profile = mkdtempSync(join(tmpdir(), 'hsi-chrome-'))
// Without --password-store, Chrome waits 25 s for a system keyring before its
// first request on a machine that has none.
const chrome = spawn(chromePath, ['--headless=new', '--no-sandbox', '--disable-gpu', '--password-store=basic', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
const exited = new Promise(resolve => chrome.once('exit', resolve))
const deadline = setTimeout(() => { console.error('Dashboard smoke test timed out'); chrome.kill('SIGKILL'); process.exit(1) }, 90_000)

const errors = []
let close = async () => { chrome.kill() }
try {
  const debugUrl = await new Promise((resolve, reject) => {
    let log = ''
    chrome.stderr.on('data', chunk => {
      log += chunk
      const m = /ws:\/\/[^/]+/.exec(log)
      if (m) resolve(m[0].replace('ws:', 'http:'))
    })
    chrome.once('exit', () => reject(new Error(`Chrome did not start: ${log}`)))
  })
  const page = (await (await fetch(`${debugUrl}/json/list`)).json()).find(t => t.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let id = 0
  const waiting = new Map()
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data)
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text)
    // Events have no id; only an answer to a command sent below has one waiting.
    const answer = waiting.get(m.id)
    if (typeof answer !== 'function') return
    waiting.delete(m.id)
    answer(m)
  }
  const send = (method, params = {}) => new Promise(resolve => { waiting.set(++id, resolve); ws.send(JSON.stringify({ id, method, params })) })
  const evaluate = async expression => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const shows = async (path, selector) => {
    await send('Page.navigate', { url: origin + path })
    for (let i = 0; i < 100 && !errors.length; i++) {
      if (await evaluate(`location.href.startsWith(${JSON.stringify(origin)}) && !!document.querySelector(${JSON.stringify(selector)})`).catch(() => false)) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`${path} does not show (${selector})`)
  }
  // Closed from inside, Chrome ends its helper processes with it.
  close = () => Promise.race([send('Browser.close'), exited])
  await send('Runtime.enable')
  await send('Page.enable')

  await shows('/login', 'form input[type=password]')
  const claims = Buffer.from(JSON.stringify({ userId: 'smoke', isAdmin: true })).toString('base64')
  await evaluate(`localStorage.setItem('token', ${JSON.stringify(`x.${claims}.x`)})`)
  await shows('/', 'aside nav button')

  const scripts = assets.filter(f => f.endsWith('.js'))
  const failed = await evaluate(`Promise.all(${JSON.stringify(scripts)}.map(f => import('/assets/' + f).then(() => null, e => f + ': ' + e))).then(r => r.filter(Boolean))`)
  errors.push(...failed)
  if (!errors.length) console.log(`Dashboard smoke test passed (${scripts.length} scripts)`)
} catch (err) {
  errors.push(err.message)
} finally {
  clearTimeout(deadline)
  await close()
  await exited
  server.closeAllConnections()
  server.close()
  // A helper may still write there for a moment: a profile left in the
  // temporary folder is no reason to fail.
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* left behind */ }
}
if (errors.length) {
  const message = `Dashboard smoke test failed:\n${[...new Set(errors)].join('\n')}`
  console.error(message)
  // Shown on the run's page, next to the failed step.
  if (process.env.GITHUB_ACTIONS) console.log(`::error::${message.replaceAll('%', '%25').replaceAll('\n', '%0A')}`)
  process.exit(1)
}
