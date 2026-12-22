import { adminProcedure, router } from '../index'
import { z } from 'zod'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { requestSync } from '../../nats'
import { log } from '../../utils/log'
import { compareVersions } from '../../utils/version'
import { readWorkerUpdateStatus } from '../../services/update-watch'
import { beginMaintenance } from '../../services/maintenance'
import { changelogBetween, whatsNewFrom, WHATS_NEW_MAX, type ReleaseSection } from '../../services/whats-new'
import { parsePrefs } from './user'

const dirname = path.dirname(fileURLToPath(import.meta.url))

function installDir(): string {
  if (process.env.INSTALL_DIR) return process.env.INSTALL_DIR
  // dev: src/trpc/routers → ../../../../../ = repo root
  return path.resolve(dirname, '../../../../..')
}

// install.sh chowns INSTALL_DIR/database/data to the app user but leaves
// INSTALL_DIR itself root-owned (0755) once the release install/update flow
// has run. The backend runs unprivileged, so the pending-update marker must
// live somewhere it can actually create a file: database/data is the one
// directory install.sh guarantees it owns. Mirrored in scripts/install.sh
// (stale-marker cleanup, the update-apply path unit and its service).
//
// The release tarball flattens the monorepo (database/ sits directly under
// INSTALL_DIR); in the dev checkout the same data dir is nested under
// packages/. INSTALL_DIR is only set in production, so its presence tells
// us which layout applies.
export function updateStateDir(): string {
  return process.env.INSTALL_DIR
    ? path.join(installDir(), 'database', 'data')
    : path.join(installDir(), 'packages', 'database', 'data')
}

// The update-apply path unit starts as soon as the marker exists: it is written
// to a temporary name in the same folder, then renamed, so the worker never reads
// a partial value.
export function writePendingUpdate(file: string, version: string): void {
  const tmp = `${file}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, version, { encoding: 'utf8', flag: 'wx' })
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

function pendingUpdateFile(): string {
  return path.join(updateStateDir(), '.pending-update')
}

// Same constraint as the pending-update marker: a fresh install cannot create
// files in INSTALL_DIR itself. Mirrored in scripts/install.sh (hsi-check-update).
function updateCheckFile(): string {
  return path.join(updateStateDir(), '.update-check.json')
}

// Written by versions before the move; read as a fallback until the next check.
function legacyUpdateCheckFile(): string {
  return path.join(installDir(), '.update-check.json')
}

export function readCurrentVersion(): string {
  const vf = path.join(installDir(), 'VERSION')
  if (fs.existsSync(vf)) return fs.readFileSync(vf, 'utf8').trim()
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installDir(), 'package.json'), 'utf8'))
    return `v${pkg.version}`
  } catch { return 'unknown' }
}

function releasesSince(from: string, current: string): ReleaseSection[] {
  try {
    return changelogBetween(fs.readFileSync(path.join(installDir(), 'CHANGELOG.md'), 'utf8'), from, current)
  } catch (e) {
    log.warn({ err: e }, 'update: could not read the changelog')
    return []
  }
}

type CheckResult = { latestVersion: string; checkedAt: string; releaseNotes?: string }

function readCheck(): CheckResult | null {
  for (const file of [updateCheckFile(), legacyUpdateCheckFile()]) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as CheckResult
    } catch { /* missing or unreadable: try the next location */ }
  }
  return null
}

const GITHUB_REPO = 'kittyruntime/home-server-interface'
let restartScheduled = false

// ── Pre-flight checks ─────────────────────────────────────────────────────────
// Run before applying an update to catch the obvious failure modes (no disk
// space, a service already down, an update already in flight). Each check is
// independent and non-blocking: a `fail` blocks the install in the UI, a `warn`
// lets it through with a visible caveat.

type PreflightStatus = 'ok' | 'warn' | 'fail'
// The dashboard words each check from its id and status; value is what it names.
type PreflightCheck = { id: 'disk' | 'services' | 'pending' | 'version' | 'release'; status: PreflightStatus; value?: string }

const MIN_FREE_BYTES = 500 * 1024 * 1024 // 500 MB headroom for download + extract

function diskFreeBytes(dir: string): Promise<number> {
  return new Promise(resolve => {
    // -P: POSIX output (single line per fs), -k: 1024-byte blocks. df can wrap
    // long device names onto their own line, so parse the last field group.
    execFile('df', ['-Pk', dir], (err, stdout) => {
      if (err) return resolve(-1)
      const lines = stdout.trim().split('\n')
      const last = lines[lines.length - 1] ?? ''
      const cols = last.trim().split(/\s+/)
      // If the device name wrapped, the numbers are on the next line; take the
      // line that has at least 4 numeric fields.
      const dataLine = cols.length >= 4 ? cols : (lines[lines.length - 2] ?? '').trim().split(/\s+/)
      const availKb = parseInt(dataLine[3] ?? '', 10)
      resolve(Number.isFinite(availKb) ? availKb * 1024 : -1)
    })
  })
}

function systemdActive(unit: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('systemctl', ['is-active', '--quiet', unit], err => resolve(!err))
  })
}

function fmtMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

export const updateRouter = router({
  status: adminProcedure.query(async () => {
    const current  = readCurrentVersion()
    const check    = readCheck()
    const pending  = fs.existsSync(pendingUpdateFile())
    const hasUpdate = check ? compareVersions(check.latestVersion, current) > 0 : false
    const worker   = await readWorkerUpdateStatus()
    return {
      current,
      latest:       check?.latestVersion  ?? null,
      hasUpdate,
      checkedAt:    check?.checkedAt      ?? null,
      releaseNotes: check?.releaseNotes   ?? null,
      pending,
      lastResult:   worker?.last          ?? null,
      previous:     worker?.previous      ?? [],
      rollbackTarget:  worker?.rollbackTarget  ?? null,
      rollbackCommand: worker?.rollbackCommand ?? null,
      repoUrl:      `https://github.com/${GITHUB_REPO}`,
    }
  }),

  // What this administrator has not seen yet of the installed version. `settle`
  // asks the dashboard to record it as seen, whether there is something to show
  // or not, so it is asked once.
  whatsNew: adminProcedure.query(async ({ ctx }): Promise<{ current: string; settle: boolean; releases: ReleaseSection[]; more: boolean }> => {
    const current = readCurrentVersion()
    const none = { current, releases: [], more: false }
    const user = await ctx.prisma.user.findUnique({ where: { id: ctx.user.userId }, select: { preferences: true, createdAt: true } })
    const seen = parsePrefs(user?.preferences).whatsNewSeen
    if (!user || seen === current || current === 'unknown') return { ...none, settle: false }
    const worker = seen ? null : await readWorkerUpdateStatus()
    // The worker did not answer: ask again at the next load.
    if (!seen && !worker) return { ...none, settle: false }
    const from = whatsNewFrom(seen, current, worker, user.createdAt)
    // An older version than the one seen (a rollback) is not recorded: coming
    // back to the newer one shows nothing twice.
    if (from === null) return { ...none, settle: !seen }
    const releases = releasesSince(from, current)
    return { current, settle: true, releases: releases.slice(0, WHATS_NEW_MAX), more: releases.length > WHATS_NEW_MAX }
  }),

  // The installed version's own notes, to read them again from Settings.
  notes: adminProcedure.query((): ReleaseSection[] => {
    const current = readCurrentVersion()
    return releasesSince('v0.0.0', current).filter(r => r.version === current)
  }),

  check: adminProcedure.mutation(async () => {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`,
      { headers: { 'User-Agent': 'hsi-update-checker', 'Accept': 'application/vnd.github+json' } },
    )
    if (!res.ok) throw new Error(`GitHub API returned ${res.status}`)
    const data = await res.json() as { tag_name: string; body?: string }
    const result: CheckResult = {
      latestVersion: data.tag_name,
      checkedAt: new Date().toISOString(),
      releaseNotes: data.body?.slice(0, 4000),
    }
    try {
      fs.writeFileSync(updateCheckFile(), JSON.stringify(result), 'utf8')
    } catch (e) {
      // The check itself succeeded: report the latest version, but say why it
      // will not be remembered instead of failing the whole request.
      log.error({ err: e, file: updateCheckFile() }, 'update: could not save the check result')
    }
    return result
  }),

  preflight: adminProcedure.query(async (): Promise<{ checks: PreflightCheck[]; canApply: boolean }> => {
    const checks: PreflightCheck[] = []

    // 1. Free disk space on the install partition
    const free = await diskFreeBytes(installDir())
    if (free < 0) {
      checks.push({ id: 'disk', status: 'warn' })
    } else if (free < MIN_FREE_BYTES) {
      checks.push({ id: 'disk', status: 'fail', value: fmtMb(free) })
    } else {
      checks.push({ id: 'disk', status: 'ok' })
    }

    // 2. HSI services are up (so the update can actually restart into the new
    //    version). Checked one by one: an active hsi.target does not mean every
    //    component is running.
    const units = ['hsi-server', 'hsi-worker', 'hsi-nats'] as const
    const states = await Promise.all(units.map(u => systemdActive(u)))
    const down = units.filter((_, i) => !states[i])
    if (down.length === 0) {
      checks.push({ id: 'services', status: 'ok' })
    } else {
      checks.push({ id: 'services', status: 'fail', value: down.join(', ') })
    }

    // 3. No update already in flight
    const pending = fs.existsSync(pendingUpdateFile())
    checks.push(
      pending
        ? { id: 'pending', status: 'fail' }
        : { id: 'pending', status: 'ok' },
    )

    // 4. Current version is known (otherwise we can't reason about the upgrade)
    const current = readCurrentVersion()
    checks.push(
      current === 'unknown'
        ? { id: 'version', status: 'warn' }
        : { id: 'version', status: 'ok' },
    )

    // 5. A release check has succeeded at least once (GitHub reachable)
    const check = readCheck()
    checks.push(
      check
        ? { id: 'release', status: 'ok' }
        : { id: 'release', status: 'warn' },
    )

    const canApply = checks.every(c => c.status !== 'fail')
    return { checks, canApply }
  }),

  execute: adminProcedure
    .input(z.object({ version: z.string().regex(/^v\d+\.\d+\.\d+$/) }))
    .mutation(({ input }) => {
      // Recorded before the marker: update-watch reports the update as failed
      // if HSI does not come back on this version.
      const attempt = { from: readCurrentVersion(), target: input.version, requestedAt: new Date().toISOString() }
      fs.writeFileSync(path.join(updateStateDir(), '.update-attempt.json'), JSON.stringify(attempt), 'utf8')
      writePendingUpdate(pendingUpdateFile(), input.version)
      beginMaintenance('update', input.version)
      return { ok: true }
    }),

  restart: adminProcedure.mutation(() => {
    if (!restartScheduled) {
      restartScheduled = true
      beginMaintenance('restart')
      // Respond to the browser and let the audit write complete before exiting.
      // The service supervisor starts the backend again after EX_TEMPFAIL.
      const timer = setTimeout(() => process.exit(75), 750)
      timer.unref()
    }
    return { ok: true }
  }),

  rebootHost: adminProcedure.mutation(async () => {
    await requestSync<{ scheduled: boolean }>('root.sys.reboot', {}, 5_000)
    beginMaintenance('reboot')
    return { ok: true }
  }),
})
