import { compareVersions } from '../utils/version'
import type { WorkerUpdateStatus } from './update-watch'

// What changed since the version an administrator last saw, read from the
// CHANGELOG.md installed with HSI: no request to GitHub, and an update that
// skips versions shows each of them.

export interface ReleaseSection { version: string; date: string | null; notes: string }

/** The newest versions shown at most: past it, the release page has the rest. */
export const WHATS_NEW_MAX = 8

/** The released versions after `from`, up to `to` included, newest first. */
export function changelogBetween(changelog: string, from: string, to: string): ReleaseSection[] {
  const out: ReleaseSection[] = []
  for (const block of changelog.split(/^## /m).slice(1)) {
    const head = /^\[(\d+\.\d+\.\d+)\](?: - (\S+))?[^\n]*\n/.exec(block)
    if (!head) continue
    const version = `v${head[1]}`
    const notes = block.slice(head[0].length).trim()
    if (notes && compareVersions(version, from) > 0 && compareVersions(version, to) <= 0) out.push({ version, date: head[2] ?? null, notes })
  }
  return out
}

/** The update that installed `current`, as the worker tells it. */
function updateTo(current: string, worker: WorkerUpdateStatus): { from: string; at: string } | null {
  const last = worker.last
  if (last?.to === current && (last.status === 'success' || last.status === 'partial')) return { from: last.from, at: last.at }
  if (last?.from === current) return null // rolled back to it
  // The worker still checks the new version while this one already answers: its
  // result is not written yet, but the snapshot taken before the update is there.
  const before = worker.rollbackTarget
  return before?.snapshotCreated ? { from: before.version, at: before.snapshotCreated } : null
}

/**
 * The version to show changes from, for an account whose last seen one is
 * `seen`, or null when there is nothing to show. Without one (its first load
 * since this exists), only an update that account lived through counts: a
 * fresh install and a new administrator have nothing new to read.
 */
export function whatsNewFrom(seen: string | undefined, current: string, worker: WorkerUpdateStatus | null, accountCreatedAt: Date): string | null {
  if (seen) return compareVersions(current, seen) > 0 ? seen : null
  const update = worker && updateTo(current, worker)
  if (!update || accountCreatedAt.getTime() > Date.parse(update.at)) return null
  return compareVersions(current, update.from) > 0 ? update.from : null
}
