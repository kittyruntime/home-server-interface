import { prisma } from '@app/database'
import { announceJobEnded, workerJobIds } from '../worker'
import { notifyTaskEnd } from './task-notifications'
import { LOST_JOB_ERROR } from './job-meta'
import { log } from '../utils/log'

// A backend restart no longer fails the jobs in flight: the worker keeps
// running them and reports their end. A job is only given up once the worker
// does not hold it, queued or running: then nothing will ever report it.

export { LOST_JOB_ERROR }
const RECONCILE_EVERY_MS = 60_000

export function staleJobIds(
  jobs: Array<{ id: string; createdAt: Date }>,
  held: Set<string>,
  now: Date,
  graceMs = 30_000,
): string[] {
  return jobs.filter(j => !held.has(j.id) && now.getTime() - j.createdAt.getTime() > graceMs).map(j => j.id)
}

export interface ReconcileDeps {
  unfinished(): Promise<Array<{ id: string; createdAt: Date }>>
  /** The jobs the worker holds, null when it cannot say. */
  held(): Promise<Set<string> | null>
  /** Fails the jobs still unfinished among ids; returns those it failed. */
  fail(ids: string[], error: string): Promise<string[]>
  /** A job ended: its waiters wake up and its owner gets a notification. */
  ended(id: string): void
}

const defaultDeps: ReconcileDeps = {
  unfinished: () => prisma.job.findMany({ where: { status: { in: ['pending', 'running'] } }, select: { id: true, createdAt: true } }),
  held: workerJobIds,
  async fail(ids, error) {
    const now = new Date()
    const failed: string[] = []
    for (const id of ids) {
      const { count } = await prisma.job.updateMany({
        where: { id, status: { in: ['pending', 'running'] } },
        data: { status: 'failed', error, finishedAt: now },
      })
      if (count > 0) failed.push(id)
    }
    return failed
  },
  ended(id) {
    announceJobEnded(id)
    void notifyTaskEnd(id)
  },
}

export async function reconcileJobs(deps: ReconcileDeps = defaultDeps): Promise<number> {
  const jobs = await deps.unfinished()
  if (jobs.length === 0) return 0
  const held = await deps.held()
  if (!held) return 0
  const ids = staleJobIds(jobs, held, new Date())
  if (ids.length === 0) return 0
  const failed = await deps.fail(ids, LOST_JOB_ERROR)
  for (const id of failed) deps.ended(id)
  if (failed.length > 0) log.warn({ count: failed.length }, 'jobs: gave up jobs the worker no longer has')
  return failed.length
}

export function startJobReconcile(): void {
  const run = () => { void reconcileJobs().catch(err => log.warn({ err }, 'jobs: reconcile failed')) }
  run()
  setInterval(run, RECONCILE_EVERY_MS).unref()
}
