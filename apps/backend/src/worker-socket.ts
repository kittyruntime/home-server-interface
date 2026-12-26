import http from 'node:http'
import { createInterface } from 'node:readline'
import { log } from './utils/log'

// HTTP over the root worker's Unix socket (apps/root-worker/socket.go): one
// connection per request, and one kept open for the events.

export function workerSocketPath(): string {
  return process.env.HSI_WORKER_SOCKET || '/run/hsi-worker.sock'
}

// These two never carry a `code`: every error the worker itself answers with
// has one, and callers tell "refused" from "no answer" that way (noAnswer).

/** The worker did not answer in time; what it was asked for may still run. */
export class WorkerTimeoutError extends Error {
  override name = 'WorkerTimeoutError'
  constructor(subject = 'request') { super(`The worker did not answer in time (${subject})`) }
}

/** The worker is not running, or went away before it answered. */
export class WorkerUnreachableError extends Error {
  override name = 'WorkerUnreachableError'
  constructor(cause?: unknown) { super('The HSI worker is not running', { cause }) }
}

export interface WorkerReply { status: number; headers: http.IncomingHttpHeaders; data: Buffer }

export function callWorker(
  method: 'GET' | 'POST',
  path: string,
  body: string | Buffer | undefined,
  opts: { timeout: number; headers?: Record<string, string> },
): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: workerSocketPath(), method, path, agent: false,
      headers: { ...opts.headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) },
    })
    const timer = setTimeout(() => req.destroy(new WorkerTimeoutError(path)), opts.timeout)
    const fail = (err: Error) => {
      clearTimeout(timer)
      reject(err instanceof WorkerTimeoutError ? err : new WorkerUnreachableError(err))
    }
    req.on('error', fail)
    req.on('response', res => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => { chunks.push(c) })
      res.on('error', fail)
      res.on('end', () => {
        clearTimeout(timer)
        resolve({ status: res.statusCode ?? 0, headers: res.headers, data: Buffer.concat(chunks) })
      })
    })
    req.end(body)
  })
}

// ── Events ────────────────────────────────────────────────────────────────────

export interface WorkerEvent {
  subject: string
  data: unknown
  /** The end of a job sent again after a reconnection: it may be known already. */
  replay?: boolean
}

/** Events in the order they came, until unsubscribe. */
export class WorkerSubscription implements AsyncIterable<WorkerEvent> {
  private readonly queue: WorkerEvent[] = []
  private wake: (() => void) | null = null
  private closed = false

  private readonly onClose: () => void

  constructor(onClose: () => void) { this.onClose = onClose }

  push(event: WorkerEvent): void {
    if (this.closed) return
    this.queue.push(event)
    this.wake?.()
  }

  unsubscribe(): void {
    if (this.closed) return
    this.closed = true
    this.onClose()
    this.wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<WorkerEvent> {
    try {
      while (true) {
        const event = this.queue.shift()
        if (event) { yield event; continue }
        if (this.closed) return
        await new Promise<void>(resolve => { this.wake = resolve })
        this.wake = null
      }
    } finally {
      this.unsubscribe()
    }
  }
}

/** Opens GET /events; resolves once the worker has taken the subscription. */
function openEvents(subject: string | null, onEvent: (e: WorkerEvent) => void, onEnd: () => void, timeout = 10_000): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const path = subject === null ? '/events' : `/events?subject=${encodeURIComponent(subject)}`
    const req = http.request({ socketPath: workerSocketPath(), path, agent: false })
    let ended = false
    const end = () => { if (!ended) { ended = true; onEnd() } }
    const timer = setTimeout(() => req.destroy(new WorkerTimeoutError(path)), timeout)
    req.on('error', err => {
      clearTimeout(timer)
      reject(err instanceof WorkerTimeoutError ? err : new WorkerUnreachableError(err))
    })
    req.on('response', res => {
      clearTimeout(timer)
      if (res.statusCode !== 200) {
        req.destroy()
        reject(new Error(`The worker refused the events (${res.statusCode})`))
        return
      }
      const lines = createInterface({ input: res, crlfDelay: Infinity })
      lines.on('line', line => {
        let event: WorkerEvent
        try { event = JSON.parse(line) as WorkerEvent } catch { return } // cut by the end of the connection
        onEvent(event)
      })
      // The lines still buffered come before the end.
      lines.on('close', end)
      // A worker that goes away: the reader passes the error on, and one nobody
      // listens to would stop the backend.
      lines.on('error', () => { lines.close(); end() })
      res.on('error', () => { lines.close(); end() })
      resolve(() => { req.destroy() })
    })
    req.end()
  })
}

/** One stream of its own (the logs of a container), read from now on. */
export async function openWorkerStream(subject: string): Promise<WorkerSubscription> {
  let close = () => {}
  const sub = new WorkerSubscription(() => close())
  close = await openEvents(subject, e => sub.push(e), () => sub.unsubscribe())
  return sub
}

const RECONNECT_MS = 250

/** The events connection, opened again whenever it ends. */
export class WorkerEvents {
  private readonly subs = new Map<WorkerSubscription, string>()
  private started = false
  private up = false

  get connected(): boolean { return this.up }

  /** pattern: an exact subject, or a prefix ending in "*". */
  subscribe(pattern: string): WorkerSubscription {
    const sub: WorkerSubscription = new WorkerSubscription(() => { this.subs.delete(sub) })
    this.subs.set(sub, pattern)
    return sub
  }

  private dispatch(event: WorkerEvent): void {
    for (const [sub, pattern] of this.subs) {
      const match = pattern.endsWith('*') ? event.subject.startsWith(pattern.slice(0, -1)) : event.subject === pattern
      if (match) sub.push(event)
    }
  }

  /** Resolves once connected the first time; keeps trying until then. */
  start(): Promise<void> {
    if (this.started) return Promise.resolve()
    this.started = true
    return new Promise(connected => {
      let warned = false
      const open = async () => {
        try {
          await openEvents(null, e => this.dispatch(e), () => {
            this.up = false
            log.warn('worker: the connection ended, connecting again')
            setTimeout(() => { void open() }, RECONNECT_MS).unref()
          })
          this.up = true
          if (warned) log.info('worker: connected')
          warned = false
          connected()
        } catch (err) {
          if (!warned) log.warn({ err }, 'worker: not reachable yet, trying again')
          warned = true
          setTimeout(() => { void open() }, RECONNECT_MS).unref()
        }
      }
      void open()
    })
  }
}
