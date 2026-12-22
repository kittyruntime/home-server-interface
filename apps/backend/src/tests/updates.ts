import assert from 'node:assert/strict'
import './setup'

const { mkdtemp, rm } = await import('node:fs/promises')
const { join } = await import('node:path')
const { tmpdir } = await import('node:os')

const watch = await import('../services/update-watch')

async function testUpdateWatch() {
  const t0 = new Date('2026-09-28T08:00:00.000Z')
  const attempt = { from: 'v1.57.0', target: 'v1.58.0', requestedAt: t0.toISOString() }
  const later = new Date(t0.getTime() + 16 * 60_000)
  const restarted = new Date(t0.getTime() + 5 * 60_000) // backend restarted by the installer
  assert.equal(watch.evaluateUpdateAttempt(attempt, 'v1.58.0', false, later, restarted).kind, 'succeeded')
  assert.equal(watch.evaluateUpdateAttempt(attempt, 'v1.57.0', true, later, restarted).kind, 'wait')
  // Just restarted: VERSION may not be written yet.
  assert.equal(watch.evaluateUpdateAttempt(attempt, 'v1.57.0', false, new Date(restarted.getTime() + 60_000), restarted).kind, 'wait')
  // Never restarted (old backend still serving while the release downloads): no alarm at 16 min...
  const before = new Date(t0.getTime() - 3_600_000)
  assert.equal(watch.evaluateUpdateAttempt(attempt, 'v1.57.0', false, later, before).kind, 'wait')
  // ...only once the installer clearly never got as far as restarting HSI.
  assert.equal(watch.evaluateUpdateAttempt(attempt, 'v1.57.0', false, new Date(t0.getTime() + 61 * 60_000), before).kind, 'failed')
  const failed = watch.evaluateUpdateAttempt(attempt, 'v1.57.0', false, later, restarted)
  assert.equal(failed.kind, 'failed')
  if (failed.kind === 'failed') {
    assert.deepEqual(
      [failed.event.type, failed.event.severity, failed.event.source, failed.event.target, failed.event.message],
      ['update.failed', 'critical', 'system.update', 'v1.58.0', 'Update to v1.58.0 failed, still running v1.57.0'],
    )
  }

  const { writeFile, access } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'hsi-update-watch-'))
  const exists = (p: string) => access(p).then(() => true, () => false)
  try {
    const events: unknown[] = []
    const dispatch = (e: unknown) => { events.push(e) }
    assert.equal(await watch.checkUpdateAttempt(dir, 'v1.57.0', later, dispatch, restarted), 'none')

    await writeFile(join(dir, watch.ATTEMPT_FILE), JSON.stringify(attempt))
    await writeFile(join(dir, '.pending-update'), 'v1.58.0')
    assert.equal(await watch.checkUpdateAttempt(dir, 'v1.57.0', later, dispatch, restarted), 'wait')

    await rm(join(dir, '.pending-update'))
    assert.equal(await watch.checkUpdateAttempt(dir, 'v1.57.0', later, dispatch, restarted), 'failed')
    assert.equal(events.length, 1)
    assert.equal(await exists(join(dir, watch.ATTEMPT_FILE)), false)
    // Emitted once.
    assert.equal(await watch.checkUpdateAttempt(dir, 'v1.57.0', later, dispatch, restarted), 'none')

    await writeFile(join(dir, watch.ATTEMPT_FILE), JSON.stringify(attempt))
    assert.equal(await watch.checkUpdateAttempt(dir, 'v1.58.0', later, dispatch, restarted), 'succeeded')
    assert.equal(events.length, 1)

    // Half-written file: removed, no event, no throw.
    await writeFile(join(dir, watch.ATTEMPT_FILE), '{"from":"v1')
    assert.equal(await watch.checkUpdateAttempt(dir, 'v1.57.0', later, dispatch, restarted), 'corrupt')
    assert.equal(await exists(join(dir, watch.ATTEMPT_FILE)), false)
    assert.equal(events.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

await testUpdateWatch()

async function testUpdateResultNotifications() {
  const { writeFile, readFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'hsi-update-result-'))
  try {
    const events: any[] = []
    const dispatch = (e: unknown) => { events.push(e) }
    const rolledBack = { from: 'v1.66.0', to: 'v1.67.0', status: 'rolled-back', step: 'health', reason: 'database check failed', at: '2026-10-22T10:00:00Z' }
    assert.equal(await watch.notifyUpdateResults(dir, [], dispatch), 0)
    assert.equal(await watch.notifyUpdateResults(dir, [{ ...rolledBack, status: 'success', at: '2026-10-21T10:00:00Z' }], dispatch), 0)
    assert.equal(await watch.notifyUpdateResults(dir, [rolledBack], dispatch), 1)
    assert.equal(events.length, 1)
    assert.deepEqual(
      [events[0].source, events[0].severity, events[0].target],
      ['system.update', 'critical', 'v1.67.0'],
    )
    assert.match(events[0].message, /rolled back/)
    assert.match(events[0].message, /health/)
    assert.match(events[0].message, /database check failed/)
    // Once per result, also across restarts (the notified time is persisted).
    assert.equal(await watch.notifyUpdateResults(dir, [rolledBack], dispatch), 0)
    assert.equal(events.length, 1)
    assert.match(await readFile(join(dir, watch.NOTIFIED_FILE), 'utf8'), /2026-10-22T10:00:00Z/)
    // A newer result is notified again; an older one never is.
    const refused = { ...rolledBack, status: 'refused', step: 'verify', reason: 'bad signature', at: '2026-10-23T10:00:00Z' }
    assert.equal(await watch.notifyUpdateResults(dir, [refused], dispatch), 1)
    assert.equal(events.length, 2)
    assert.match(events[1].message, /refused/)
    assert.equal(await watch.notifyUpdateResults(dir, [rolledBack], dispatch), 0)
    const failedRollback = { ...rolledBack, status: 'rollback-failed', at: '2026-10-24T10:00:00Z' }
    assert.equal(await watch.notifyUpdateResults(dir, [failedRollback], dispatch), 1)
    assert.match(events[2].message, /rollback failed/)
    // A rollback the administrator ran by hand is no failure to alert on; a manual
    // rollback that failed still is.
    const manual = { ...rolledBack, step: 'manual', reason: 'rolled back by the administrator', at: '2026-10-25T10:00:00Z' }
    assert.equal(await watch.notifyUpdateResults(dir, [manual], dispatch), 0)
    assert.equal(events.length, 3)
    const manualFailed = { ...manual, status: 'rollback-failed', at: '2026-10-26T10:00:00Z' }
    assert.equal(await watch.notifyUpdateResults(dir, [manualFailed], dispatch), 1)
    // A corrupt notified file does not stop the alert.
    await writeFile(join(dir, watch.NOTIFIED_FILE), '{nope')
    assert.equal(await watch.notifyUpdateResults(dir, [failedRollback], dispatch), 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

await testUpdateResultNotifications()

async function testUpdateResultHistory() {
  const dir = await mkdtemp(join(tmpdir(), 'hsi-update-history-'))
  try {
    const events: any[] = []
    const dispatch = (e: unknown) => { events.push(e) }
    // Two results written between two checks: both notified, oldest first, once each.
    const refused = { from: 'v1.67.1', to: 'v1.67.9', status: 'refused', step: 'verify', reason: 'bad signature', at: '2026-10-23T05:18:42Z' }
    const rolledBack = { from: 'v1.67.1', to: 'v1.67.2', status: 'rolled-back', step: 'health', reason: 'server down', at: '2026-10-23T05:21:10Z' }
    assert.equal(await watch.notifyUpdateResults(dir, [rolledBack, refused], dispatch), 2)
    assert.deepEqual(events.map(e => e.target), ['v1.67.9', 'v1.67.2'])
    assert.equal(await watch.notifyUpdateResults(dir, [refused, rolledBack], dispatch), 0)
    const ok = { ...rolledBack, status: 'success', step: 'commit', at: '2026-10-23T06:00:00Z' }
    const manual = { ...rolledBack, step: 'manual', at: '2026-10-23T06:10:00Z' }
    assert.equal(await watch.notifyUpdateResults(dir, [refused, rolledBack, ok, manual], dispatch), 0)
    assert.equal(events.length, 2)

    // A result written after the boot check is notified when the worker announces it.
    const dir2 = await mkdtemp(join(tmpdir(), 'hsi-update-announce-'))
    let history: any[] = []
    let announce: () => void = () => {}
    const seen: any[] = []
    const watcher = watch.watchUpdateResults({
      dir: () => dir2,
      readStatus: async () => ({ last: history.at(-1) ?? null, current: 'v1.67.1', previous: [], history }),
      dispatch: e => { seen.push(e) },
      subscribe: cb => { announce = cb },
    })
    await watcher.check()
    assert.equal(seen.length, 0)
    history = [rolledBack]
    announce()
    await watcher.idle()
    assert.equal(seen.length, 1)
    assert.equal(seen[0].target, 'v1.67.2')
    // An older worker reports only last: it is still read.
    history = []
    const legacy = watch.watchUpdateResults({
      dir: () => dir2, dispatch: e => { seen.push(e) }, subscribe: () => {},
      readStatus: async () => ({ last: { ...refused, at: '2026-10-24T00:00:00Z' }, current: 'v1.67.1', previous: [] }),
    })
    await legacy.check()
    assert.equal(seen.length, 2)
    await rm(dir2, { recursive: true, force: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

await testUpdateResultHistory()

async function testPendingUpdateIsWrittenAtomically() {
  const { writePendingUpdate } = await import('../trpc/routers/update')
  const { readFile, link, readdir, writeFile } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'hsi-pending-'))
  try {
    const marker = join(dir, '.pending-update')
    // A second name for the old file: an in-place write would change it too, a
    // rename replaces the marker with a new, complete file.
    await writeFile(marker, 'v1.0.0')
    await link(marker, join(dir, 'witness'))
    writePendingUpdate(marker, 'v1.67.0')
    assert.equal(await readFile(marker, 'utf8'), 'v1.67.0')
    assert.equal(await readFile(join(dir, 'witness'), 'utf8'), 'v1.0.0', 'the marker was written in place')
    assert.deepEqual((await readdir(dir)).sort(), ['.pending-update', 'witness'], 'a temporary file was left')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

await testPendingUpdateIsWrittenAtomically()
