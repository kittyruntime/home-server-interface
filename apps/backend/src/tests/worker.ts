import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { WorkerEvents, WorkerTimeoutError, WorkerUnreachableError, callWorker, openWorkerStream, type WorkerSubscription } from '../worker-socket'
import { requestReadChunk, requestSync, requestThumb, writeChunk } from '../worker'
import { noAnswer } from '../services/sharing-plan'

// The backend's side of the worker's socket, against a small server that
// answers as apps/root-worker/socket.go does.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsi-worker-'))
const socket = path.join(dir, 'w.sock')
const previous = process.env.HSI_WORKER_SOCKET
process.env.HSI_WORKER_SOCKET = socket

const seen: Array<{ url: string; meta?: string; body: Buffer }> = []
const streams = new Set<http.ServerResponse>()

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const url = req.url ?? ''
    seen.push({ url, meta: req.headers['x-meta'] as string | undefined, body: Buffer.concat(chunks) })
    if (url.startsWith('/events')) {
      res.writeHead(200)
      res.flushHeaders()
      streams.add(res)
      res.on('close', () => streams.delete(res))
      return
    }
    const answers: Record<string, () => void> = {
      '/rpc/root.ok': () => res.end(JSON.stringify({ ok: true, result: { n: 1 } })),
      '/rpc/root.refused': () => res.end(JSON.stringify({ ok: false, error: 'No', code: 'ERR' })),
      '/rpc/root.silent': () => {},
      '/rpc/root.dies': () => res.destroy(),
      '/rpc/root.fs.read-chunk': () => res.end(Buffer.from([0, 255, 10])),
      '/rpc/root.fs.write-chunk': () => res.end(JSON.stringify({ ok: true })),
      '/rpc/root.fs.thumb': () => {
        if (JSON.parse(Buffer.concat(chunks).toString()).path === '/bad') {
          res.setHeader('X-Chunk-Error', '1')
          res.end(JSON.stringify({ ok: false, error: 'busy', code: 'EBUSY' }))
          return
        }
        res.setHeader('X-Duration', '12.5')
        res.setHeader('X-Version', 'v1')
        res.end('jpeg')
      },
    }
    const answer = answers[url]
    if (answer) answer()
    else res.writeHead(404).end('{"ok":false,"error":"unknown"}')
  })
})
const listen = () => new Promise<void>(resolve => server.listen(socket, resolve))
const send = (line: string) => { for (const s of streams) s.write(line) }
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (ok()) return
    await new Promise(r => setTimeout(r, 10))
  }
  assert.fail(what)
}
const nextOf = async (sub: WorkerSubscription) => (await sub[Symbol.asyncIterator]().next()).value

async function testRequests() {
  // Nobody listens yet.
  await assert.rejects(requestSync('root.ok', {}), (e: any) => e instanceof WorkerUnreachableError && noAnswer(e))
  await listen()
  assert.deepEqual(await requestSync('root.ok', { a: 'b' }), { n: 1 })
  assert.equal(seen.at(-1)?.body.toString(), '{"a":"b"}')
  // What the worker refuses carries a code; what it does not answer never does.
  await assert.rejects(requestSync('root.refused', {}), (e: any) => e.code === 'ERR' && !noAnswer(e))
  await assert.rejects(requestSync('root.silent', {}, 50), (e: any) => e instanceof WorkerTimeoutError && noAnswer(e))
  await assert.rejects(requestSync('root.dies', {}), (e: any) => e instanceof WorkerUnreachableError && noAnswer(e))
  await assert.rejects(requestSync('root.unknown', {}), /answered 404/)
}

async function testBinary() {
  assert.deepEqual(await requestReadChunk('/f', 0, 3, 'u', '/'), Buffer.from([0, 255, 10]))
  assert.deepEqual(await requestThumb({ path: '/f', size: 256, linuxUsername: 'u', allowedRoot: '/' }), { data: Buffer.from('jpeg'), duration: 12.5, version: 'v1' })
  await assert.rejects(requestThumb({ path: '/bad', size: 256, linuxUsername: 'u', allowedRoot: '/' }), (e: any) => e.code === 'EBUSY')
  // A folder name no HTTP header could carry as is.
  const destDir = '/srv/\u00e9t\u00e9 \u5199\u771f'
  await writeChunk({ uploadId: 'x', offset: 2, destDir, linuxUsername: 'u', allowedRoot: '/srv', data: Buffer.from([1, 0, 2]) })
  const sent = seen.at(-1)
  assert.deepEqual(sent?.body, Buffer.from([1, 0, 2]))
  assert.equal(JSON.parse(Buffer.from(sent?.meta ?? '', 'base64').toString()).destDir, destDir)
}

async function testEvents() {
  const events = new WorkerEvents()
  const vm = events.subscribe('events.vm.*')
  const update = events.subscribe('events.update.result')
  await events.start()
  assert.equal(events.connected, true)
  // Two events in one write, the second cut in half.
  send('{"subject":"events.vm.started","data":{"name":"a"}}\n{"subject":"events.upd')
  send('ate.result","data":1,"replay":true}\n')
  assert.deepEqual(await nextOf(vm), { subject: 'events.vm.started', data: { name: 'a' } })
  assert.deepEqual(await nextOf(update), { subject: 'events.update.result', data: 1, replay: true })

  // The worker restarts: said at once, and connected again by itself.
  const again = events.subscribe('events.vm.*')
  for (const s of streams) s.destroy()
  await until('the lost connection was not noticed', () => !events.connected)
  await until('never connected again', () => events.connected && streams.size === 1)
  send('{"subject":"events.vm.stopped","data":{}}\n')
  assert.equal((await nextOf(again))?.subject, 'events.vm.stopped')
}

async function testStream() {
  const sub = await openWorkerStream('_INBOX.logs.1')
  assert.equal(seen.at(-1)?.url, '/events?subject=_INBOX.logs.1')
  const before = streams.size
  send('{"subject":"_INBOX.logs.1","data":{"line":"one"}}\n{"subject":"_INBOX.logs.1","data":{"line":"two"}}\n')
  const lines: string[] = []
  for await (const e of sub) {
    lines.push((e.data as { line: string }).line)
    if (lines.length === 2) break
  }
  assert.deepEqual(lines, ['one', 'two'])
  // Leaving the loop closes the connection, so the worker stops the stream.
  await until('the stream stayed open', () => streams.size === before - 1)
  // A worker that goes away ends the loop instead of leaving it waiting.
  const cut = await openWorkerStream('_INBOX.logs.2')
  setTimeout(() => { for (const s of streams) s.destroy() }, 20)
  for await (const _ of cut) assert.fail('no line was sent')
}

try {
  await testRequests()
  await testBinary()
  await testEvents()
  await testStream()
  assert.equal((await callWorker('GET', '/jobs', undefined, { timeout: 500 })).status, 404)
} finally {
  server.closeAllConnections()
  server.close()
  if (previous === undefined) delete process.env.HSI_WORKER_SOCKET
  else process.env.HSI_WORKER_SOCKET = previous
  fs.rmSync(dir, { recursive: true, force: true })
}
