import { EventEmitter } from 'node:events'
import type { FastifyBaseLogger } from 'fastify'
import { prisma } from '@app/database'
import crypto from 'node:crypto'
import { encodeJobMeta, jobKind, type JobMeta } from './services/job-meta'
import { notifyTaskEnd } from './services/task-notifications'
import { jobProgress } from './services/job-progress'
import { LOST_JOB_ERROR } from './services/job-meta'
import { callWorker, openWorkerStream, WorkerEvents, WorkerUnreachableError, type WorkerReply, type WorkerSubscription } from './worker-socket'

// ── Connection ────────────────────────────────────────────────────────────────

const events = new WorkerEvents()
// Listening before the connection opens: the worker starts by sending again
// the ends of jobs this backend may have missed.
const jobEvents = events.subscribe('events.job.*')

const FIRST_CONNECTION_MS = 15_000

/** Connects to the worker, for as long as the backend runs. Returns once it
 *  answers, or after a while without it: HSI then starts and says it is degraded. */
export async function connectWorker(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    events.start(),
    new Promise<void>(resolve => { timer = setTimeout(resolve, FIRST_CONNECTION_MS) }),
  ])
  clearTimeout(timer)
}

export function isWorkerConnected(): boolean {
  return events.connected
}

/** The jobs the worker holds, queued or running, or null when it cannot say. */
export async function workerJobIds(): Promise<Set<string> | null> {
  try {
    const res = await callWorker('GET', '/jobs', undefined, { timeout: 5_000 })
    return new Set((JSON.parse(res.data.toString()) as { ids: string[] }).ids)
  } catch {
    return null
  }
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

  try {
    await queueJob(`root.${action}`, JSON.stringify({ jobId, ...payload }))
  } catch (err) {
    // Never left "pending": nothing would ever run it.
    await prisma.job.update({
      where: { id: jobId },
      data: { status: 'failed', error: err instanceof Error ? err.message : String(err), finishedAt: new Date() },
    })
    throw err
  }

  return jobId
}

// A worker that restarts is back within seconds. Sending the job again is
// safe: the worker runs a given id once.
const QUEUE_RETRIES = 10
const QUEUE_RETRY_MS = 1_000

async function queueJob(subject: string, body: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await callWorker('POST', `/jobs/${subject}`, body, { timeout: 10_000 })
      if (res.status === 202) return
      throw new Error((JSON.parse(res.data.toString()) as { error?: string }).error ?? 'The worker refused the job')
    } catch (err) {
      if (!(err instanceof WorkerUnreachableError) || attempt >= QUEUE_RETRIES) throw err
      await new Promise(resolve => setTimeout(resolve, QUEUE_RETRY_MS))
    }
  }
}

// ── Sync request-reply ────────────────────────────────────────────────────────

type WorkerResponse<T> =
  | { ok: true;  result: T }
  | { ok: false; error: string; code?: string }

async function request(subject: string, body: string | Buffer, timeout: number, headers?: Record<string, string>): Promise<WorkerReply> {
  const res = await callWorker('POST', `/rpc/${subject}`, body, { timeout, headers })
  // Not a handler's answer: the worker does not know the subject, or could not read the request.
  if (res.status !== 200) throw new Error(`${subject}: the worker answered ${res.status}`)
  return res
}

export async function requestSync<T>(
  subject: string,
  payload: Record<string, unknown>,
  timeout = 10_000,
): Promise<T> {
  const res = await request(subject, JSON.stringify(payload), timeout)
  let resp: WorkerResponse<T>
  try {
    resp = JSON.parse(res.data.toString()) as WorkerResponse<T>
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
  const res = await request('root.fs.read', JSON.stringify({ path, linuxUsername, allowedRoot }), timeout)
  return res.data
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
  const res = await request('root.fs.read-chunk', JSON.stringify({ path, offset, length, linuxUsername, allowedRoot }), timeout)
  if (res.headers['x-chunk-error']) {
    let resp: { error?: string; code?: string }
    try {
      resp = JSON.parse(res.data.toString()) as { error?: string; code?: string }
    } catch {
      throw new Error('Invalid worker error response')
    }
    throw Object.assign(new Error(resp.error ?? 'read-chunk failed'), { code: resp.code })
  }
  return res.data
}

/** A JPEG thumbnail made by the worker as the user (empty: nothing to show), how long a film or a song lasts, and the version of the file it was made from. */
export async function requestThumb(
  input: { path: string; size: number; linuxUsername: string; allowedRoot: string },
  timeout = 60_000,
): Promise<{ data: Buffer; duration: number; version: string }> {
  const res = await request('root.fs.thumb', JSON.stringify(input), timeout)
  if (res.headers['x-chunk-error']) {
    const resp = JSON.parse(res.data.toString()) as { error?: string; code?: string }
    throw Object.assign(new Error(resp.error ?? 'thumbnail failed'), { code: resp.code })
  }
  return { data: res.data, duration: Number(res.headers['x-duration']) || 0, version: String(res.headers['x-version'] ?? '') }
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
  const meta = JSON.stringify({
    uploadId:      opts.uploadId,
    offset:        opts.offset,
    destDir:       opts.destDir,
    linuxUsername: opts.linuxUsername,
    allowedRoot:   opts.allowedRoot,
  })
  // Base64: the folder's name may hold characters a header cannot.
  const res = await request('root.fs.write-chunk', opts.data, timeout, { 'x-meta': Buffer.from(meta).toString('base64') })
  let resp: { ok: boolean; error?: string; code?: string }
  try {
    resp = JSON.parse(res.data.toString()) as { ok: boolean; error?: string; code?: string }
  } catch {
    throw new Error('Invalid worker response')
  }
  if (!resp.ok) {
    throw Object.assign(new Error(resp.error ?? 'write-chunk failed'), { code: resp.code })
  }
}

// ── Subscriptions ─────────────────────────────────────────────────────────────

/** Events of the worker: an exact subject, or a prefix ending in "*". */
export function workerEvents(pattern: string): WorkerSubscription {
  return events.subscribe(pattern)
}

/** The lines of a stream the worker sends to inbox. Open it before asking for
 *  the stream, so the first lines are not missed. */
export function workerStream(inbox: string): Promise<WorkerSubscription> {
  return openWorkerStream(inbox)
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

async function missedEnd(jobId: string): Promise<boolean> {
  return await prisma.job.count({
    where: { id: jobId, OR: [{ status: { in: ['pending', 'running'] } }, { error: LOST_JOB_ERROR }] },
  }) > 0
}

export async function startEventSubscriber(log: FastifyBaseLogger): Promise<void> {
  for await (const msg of jobEvents) {
    try {
      const event = msg.data as JobEvent
      if (!event?.jobId) {
        log.warn('worker: job event without jobId, skipping')
        continue
      }
      // Sent again after a reconnection: only news if this backend missed it
      // (or gave the job up for lost).
      if (msg.replay && !await missedEnd(event.jobId)) continue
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
      log.error(e, 'worker: event subscriber error')
    }
  }
}
