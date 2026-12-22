import { EventEmitter } from 'node:events'
import { connect, headers } from '@nats-io/transport-node'
import type { NatsConnection, Subscription } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, JetStreamApiError } from '@nats-io/jetstream'
import type { JetStreamClient, JetStreamManager } from '@nats-io/jetstream'
import type { FastifyBaseLogger } from 'fastify'
import { prisma } from '@app/database'
import crypto from 'node:crypto'
import { encodeJobMeta, jobKind, type JobMeta } from './services/job-meta'
import { notifyTaskEnd } from './services/task-notifications'
import { jobProgress } from './services/job-progress'

let nc: NatsConnection
let js: JetStreamClient

// ── Stream definition ─────────────────────────────────────────────────────────

const TASK_STREAM = {
  name: 'TASKS',
  subjects: [
    'root.fs.mkdir',
    'root.fs.touch',
    'root.fs.copy',
    'root.fs.move',
    'root.fs.rename',
    'root.fs.delete',
    'root.fs.finalize',
    'root.fs.chmod',
    'root.fs.chown',
    'root.fs.zip',
    'root.fs.unzip',
    'root.container.composeUp',
    'root.container.composeStop',
    'root.container.composeRestart',
    'root.container.composeDown',
  ],
}

// ── Connect ───────────────────────────────────────────────────────────────────

export async function connectNats(): Promise<void> {
  const servers = process.env.NATS_URL ?? 'nats://127.0.0.1:4222'
  const user    = process.env.NATS_USER ?? 'backend'
  const pass    = process.env.NATS_PASS ?? 'backend-dev'

  // Retry the initial connection for up to 60 s.  systemd's After= guarantees
  // nats is *started* before us, but not necessarily ready yet.
  const deadline = Date.now() + 60_000
  while (true) {
    try {
      nc = await connect({ servers, user, pass })
      break
    } catch (e: any) {
      if (Date.now() >= deadline) throw e
      await new Promise<void>(r => setTimeout(r, 2_000))
    }
  }
  js = jetstream(nc)

  // Ensure the task stream exists (idempotent: the worker does the same).
  const jsm: JetStreamManager = await jetstreamManager(nc)
  try {
    await jsm.streams.add(TASK_STREAM as any)
  } catch (e: any) {
    if (e instanceof JetStreamApiError && e.message.includes('stream name already in use')) {
      await jsm.streams.update('TASKS', TASK_STREAM as any)
    } else {
      throw e
    }
  }
}

/** What the worker's consumer still holds, or null when NATS cannot say. */
export async function consumerState(): Promise<{ numPending: number; numAckPending: number } | null> {
  try {
    const jsm = await jetstreamManager(nc)
    const info = await jsm.consumers.info('TASKS', 'root-worker')
    return { numPending: info.num_pending, numAckPending: info.num_ack_pending }
  } catch {
    return null
  }
}

// ── Health ────────────────────────────────────────────────────────────────────

export function isNatsConnected(): boolean {
  return !!nc && !nc.isClosed() && !nc.isDraining()
}

// ── Publish async job ─────────────────────────────────────────────────────────

// Container jobs all carry the app name: no call site has to repeat it.
function defaultMeta(action: string, payload: Record<string, unknown>): Omit<JobMeta, 'kind'> {
  return jobKind(action) === 'container' && typeof payload.name === 'string' ? { name: payload.name } : {}
}

export async function publishJob(
  action:  string,
  payload: Record<string, unknown>,
  userId?: string,
  meta?: Omit<JobMeta, 'kind'>,
): Promise<string> {
  const jobId = crypto.randomUUID()

  await prisma.job.create({
    data: { id: jobId, status: 'pending', action, userId, meta: encodeJobMeta({ kind: jobKind(action), ...defaultMeta(action, payload), ...meta }) },
  })

  const subject = `root.${action}`
  await js.publish(subject, JSON.stringify({ jobId, ...payload }))

  return jobId
}

// ── Sync request-reply ────────────────────────────────────────────────────────

type WorkerResponse<T> =
  | { ok: true;  result: T }
  | { ok: false; error: string; code?: string }

export async function requestSync<T>(
  subject: string,
  payload: Record<string, unknown>,
  timeout = 10_000,
): Promise<T> {
  const msg = await nc.request(subject, JSON.stringify(payload), { timeout })
  let resp: WorkerResponse<T>
  try {
    resp = JSON.parse(msg.string()) as WorkerResponse<T>
  } catch {
    throw new Error('Invalid worker response')
  }
  if (!resp.ok) {
    // Never surface an empty message: the dashboard would show a blank error.
    const message = resp.error?.trim() || `${subject} failed${resp.code ? ` (${resp.code})` : ''} without an error message`
    throw Object.assign(new Error(message), { code: resp.code })
  }
  return resp.result
}

// Build a zip of a shared directory into the worker's temp dir; returns the
// temp path + size (worker enforces a disk guard). The build can take a while
// for large folders, hence the long timeout. Stream it out with
// requestReadChunk, then remove it with requestRmTemp.
export async function requestZipTemp(
  path: string,
  linuxUsername: string,
  allowedRoot: string,
  timeout = 300_000,
): Promise<{ path: string; size: number }> {
  return requestSync<{ path: string; size: number }>(
    'root.fs.zip-temp',
    { path, linuxUsername, allowedRoot },
    timeout,
  )
}

// Remove a share zip built by requestZipTemp (best-effort; the worker refuses
// any path that isn't one of its own temp archives).
export async function requestRmTemp(path: string): Promise<void> {
  await requestSync<{ ok: boolean }>('root.fs.rm-temp', { path })
}

// Download uses binary reply: the worker sends raw bytes, not JSON.
export async function requestRead(
  path: string,
  linuxUsername: string,
  allowedRoot: string,
  timeout = 30_000,
): Promise<Buffer> {
  const msg = await nc.request(
    'root.fs.read',
    JSON.stringify({ path, linuxUsername, allowedRoot }),
    { timeout },
  )
  return Buffer.from(msg.data)
}

// Chunked counterpart to requestRead: fetches at most `length` bytes
// starting at `offset` (the worker caps this at 4 MB server-side
// regardless of what's requested). Binary reply, same as requestRead.
// May return fewer bytes than requested (EOF) or an empty buffer (offset
// at/past EOF); both are valid; the caller's own end-offset bookkeeping
// decides when to stop asking for more.
export async function requestReadChunk(
  path: string,
  offset: number,
  length: number,
  linuxUsername: string,
  allowedRoot: string,
  timeout = 10_000,
): Promise<Buffer> {
  const msg = await nc.request(
    'root.fs.read-chunk',
    JSON.stringify({ path, offset, length, linuxUsername, allowedRoot }),
    { timeout },
  )
  if (msg.headers?.get('X-Chunk-Error')) {
    let resp: { error?: string; code?: string }
    try {
      resp = JSON.parse(msg.string()) as { error?: string; code?: string }
    } catch {
      throw new Error('Invalid worker error response')
    }
    throw Object.assign(new Error(resp.error ?? 'read-chunk failed'), { code: resp.code })
  }
  return Buffer.from(msg.data)
}

/** A JPEG thumbnail made by the worker as the user (empty: nothing to show), how long a film or a song lasts, and the version of the file it was made from. */
export async function requestThumb(
  input: { path: string; size: number; linuxUsername: string; allowedRoot: string },
  timeout = 60_000,
): Promise<{ data: Buffer; duration: number; version: string }> {
  const msg = await nc.request('root.fs.thumb', JSON.stringify(input), { timeout })
  if (msg.headers?.get('X-Chunk-Error')) {
    const resp = JSON.parse(msg.string()) as { error?: string; code?: string }
    throw Object.assign(new Error(resp.error ?? 'thumbnail failed'), { code: resp.code })
  }
  return { data: Buffer.from(msg.data), duration: Number(msg.headers?.get('X-Duration')) || 0, version: msg.headers?.get('X-Version') ?? '' }
}

// Write a chunk at its byte offset into the upload temp file via the worker.
// Binary chunk data is sent as the raw message body; metadata goes in a header.
export async function writeChunk(opts: {
  uploadId:      string
  offset:        number
  destDir:       string
  linuxUsername: string
  allowedRoot:   string
  data:          Buffer
}, timeout = 30_000): Promise<void> {
  const h = headers()
  h.set('X-Meta', JSON.stringify({
    uploadId:      opts.uploadId,
    offset:        opts.offset,
    destDir:       opts.destDir,
    linuxUsername: opts.linuxUsername,
    allowedRoot:   opts.allowedRoot,
  }))
  const msg = await nc.request(
    'root.fs.write-chunk',
    opts.data,
    { headers: h, timeout },
  )
  let resp: { ok: boolean; error?: string; code?: string }
  try {
    resp = JSON.parse(msg.string()) as { ok: boolean; error?: string; code?: string }
  } catch {
    throw new Error('Invalid worker response')
  }
  if (!resp.ok) {
    throw Object.assign(new Error(resp.error ?? 'write-chunk failed'), { code: resp.code })
  }
}

// ── Raw subscription (used by SSE streaming routes) ───────────────────────────

export function natsSubscribe(subject: string): Subscription {
  return nc.subscribe(subject)
}

// ── Event subscriber ──────────────────────────────────────────────────────────

// Jobs reported finished, by jobId, once their row is updated: waiters react
// to the worker's event instead of polling the database.
const jobEnded = new EventEmitter()
jobEnded.setMaxListeners(0)

/** A job ended outside the worker's events (given up by reconcile): wake its waiters. */
export function announceJobEnded(jobId: string): void {
  jobEnded.emit(jobId)
}

// A job's end could still be missed (a backend restart in between, an event
// lost): waiters look at the row again at least this often.
const JOB_RECHECK_MS = 5_000

/**
 * Resolves once the worker reports jobId finished, or after ms at most.
 * Call it before reading the job's row, so an end in between is not missed;
 * always call cancel.
 */
export function jobEndSignal(jobId: string, ms: number): { ended: Promise<void>; cancel: () => void } {
  let cancel = () => {}
  const ended = new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); jobEnded.off(jobId, done); resolve() }
    const timer = setTimeout(done, Math.max(0, Math.min(ms, JOB_RECHECK_MS)))
    jobEnded.on(jobId, done)
    cancel = done
  })
  return { ended, cancel }
}

export type JobEvent = {
  jobId:   string
  status:  'running' | 'progress' | 'completed' | 'failed'
  result?: unknown
  error?:  string
  /** status "progress": bytes done out of the total. */
  progress?: { done: number; total: number }
}

/** Row update for a worker event: "running" stamps the start, an end the finish. */
/** A worker event that changes the job's row (progress stays in memory). */
export type JobRowEvent = JobEvent & { status: 'running' | 'completed' | 'failed' }

export function jobEventUpdate(event: JobRowEvent, now: Date) {
  if (event.status === 'running') return { status: 'running', startedAt: now }
  return {
    status: event.status,
    result: event.result != null ? JSON.stringify(event.result) : null,
    error:  event.error ?? null,
    finishedAt: now,
  }
}

export async function startEventSubscriber(log: FastifyBaseLogger): Promise<void> {
  const sub = nc.subscribe('events.job.*')

  for await (const msg of sub) {
    try {
      let event: JobEvent
      try {
        event = JSON.parse(msg.string()) as JobEvent
      } catch {
        log.warn('nats: event subscriber received invalid JSON, skipping message')
        continue
      }
      if (!event.jobId) {
        log.warn('nats: event subscriber received message without jobId, skipping')
        continue
      }
      if (event.status === 'progress') {
        // In memory only: once a second per job, the database has no use for it.
        if (event.progress) jobProgress.record(event.jobId, event.progress)
        continue
      }
      if (event.status === 'running') {
        // A late "running" never overwrites an end that was already recorded.
        await prisma.job.updateMany({
          where: { id: event.jobId, status: { in: ['pending', 'running'] } },
          data: jobEventUpdate(event as JobRowEvent, new Date()),
        })
        continue
      }
      const job = await prisma.job.update({
        where: { id: event.jobId },
        data: jobEventUpdate(event as JobRowEvent, new Date()),
      })
      jobProgress.forget(job.id)
      jobEnded.emit(job.id)
      void notifyTaskEnd(job.id)
      // Same jobId as the worker's log, so a failure can be followed across both.
      if (event.status === 'failed') {
        log.warn({ jobId: job.id, action: job.action, userId: job.userId, error: event.error }, 'job failed')
      } else {
        log.info({ jobId: job.id, action: job.action }, 'job finished')
      }
    } catch (e) {
      log.error(e, 'nats: event subscriber error')
    }
  }
}
