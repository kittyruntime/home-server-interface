import type { PrismaClient } from '@app/database'
import { holdFor } from './volume-guard'
import { requestSync } from '../worker'
import { log } from '../utils/log'
import { overlayShares, type ShareChange } from './sharing-plan'
import { parseNfsClients } from './nfs'
import { noteRenderedSmb, smbAuditSupported, workerSmbSettings, type SmbSettingsPatch } from './smb-events.service'

/** The settings every smb.sync input carries, so no sync drops them. */
export async function currentSmbSettings(prisma: PrismaClient, patch?: SmbSettingsPatch) {
  return workerSmbSettings(prisma, { audit: await smbAuditSupported(), patch })
}

// Never expose privileged/system accounts over Samba: writing to shares as root
// is unsafe and Samba blocks it anyway (a root SMB login falls back to guest →
// read-only). A user mapped to such an account simply isn't a share user; use a
// normal account for SMB.
const NON_SHAREABLE_LINUX = new Set(['root'])
function isShareableLinux(linux: string | null | undefined): linux is string {
  return !!linux && !NON_SHAREABLE_LINUX.has(linux)
}

/** Why a permitted user can't actually use file sharing, or null if they can. */
export function shareExclusionReason(linuxUsername: string | null | undefined): string | null {
  if (!linuxUsername) return 'No Linux account: set a Linux username for this account.'
  if (NON_SHAREABLE_LINUX.has(linuxUsername)) return `System account "${linuxUsername}" is not allowed over SMB; use a non-root account.`
  return null
}

/** Linux usernames of all admins (excluding root/system accounts): admins have
 *  full access, so they're added to every share/place's write set. */
export async function adminLinuxUsers(prisma: PrismaClient): Promise<string[]> {
  const admins = await prisma.user.findMany({
    where: { isAdmin: true },
    select: { username: true },
  })
  return admins.map(a => a.username).filter(isShareableLinux)
}

export interface ShareUserEntry {
  username:      string        // HSI username
  linuxUsername: string | null
  write:         boolean
  /** How the access is granted: directly, or through a group. */
  via:           'user' | 'group'
}

export interface ResolvedShareUsers {
  validUsers: string[]
  writeUsers: string[]
  /** App usernames that have access to the Place but no linuxUsername: they
   *  cannot get a Samba account and are excluded from the effective share. */
  excludedUsernames: string[]
  /** Every app-user with a permission on the place (for diagnostics). */
  entries: ShareUserEntry[]
}

/** Aggregates UserPlacePermission + GroupPlacePermission for a Place (same
 *  read/write semantics as the rest of the app) into Samba user lists. */
export async function resolveShareUsers(
  prisma: PrismaClient,
  placeId: string,
): Promise<ResolvedShareUsers> {
  const [userPerms, groupPerms] = await Promise.all([
    prisma.userPlacePermission.findMany({
      where: { placeId, canRead: true },
      select: {
        canWrite: true,
        user: { select: { username: true } },
      },
    }),
    prisma.groupPlacePermission.findMany({
      where: { placeId, canRead: true },
      select: {
        canWrite: true,
        group: {
          select: {
            members: {
              select: { user: { select: { username: true } } },
            },
          },
        },
      },
    }),
  ])

  const byUsername = new Map<string, { linux: string | null; write: boolean; via: 'user' | 'group' }>()
  const add = (u: { username: string; linuxUsername: string | null }, write: boolean, via: 'user' | 'group') => {
    const cur = byUsername.get(u.username)
    if (cur) cur.write = cur.write || write
    else byUsername.set(u.username, { linux: u.linuxUsername, write, via })
  }
  for (const p of userPerms) add({ username: p.user.username, linuxUsername: p.user.username }, p.canWrite, 'user')
  for (const p of groupPerms) for (const m of p.group.members) add({ username: m.user.username, linuxUsername: m.user.username }, p.canWrite, 'group')

  const validUsers: string[] = []
  const writeUsers: string[] = []
  const excludedUsernames: string[] = []
  for (const [username, info] of byUsername) {
    // No linux account, or a blocked system account (root) → can't be a share user.
    if (!isShareableLinux(info.linux)) {
      excludedUsernames.push(username)
      continue
    }
    validUsers.push(info.linux)
    if (info.write) writeUsers.push(info.linux)
  }
  validUsers.sort()
  writeUsers.sort()
  excludedUsernames.sort()
  const entries: ShareUserEntry[] = [...byUsername.entries()].map(([username, info]) => ({
    username, linuxUsername: info.linux, write: info.write, via: info.via,
  }))
  return { validUsers, writeUsers, excludedUsernames, entries }
}

function sanitizeSmbName(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 32)
  return cleaned || 'share'
}

export function effectiveSmbName(
  share: { smbName: string | null },
  placeName: string,
): string {
  return share.smbName ?? sanitizeSmbName(placeName)
}

/** Share definitions as they will be once `username` is deleted: the
 *  username is the user's Linux/Samba account, and their only contribution. */
export function dropUserFromDefs<T extends { validUsers: string[]; writeUsers: string[] }>(defs: T[], username: string): T[] {
  return defs.map(d => ({
    ...d,
    validUsers: d.validUsers.filter(u => u !== username),
    writeUsers: d.writeUsers.filter(u => u !== username),
  }))
}

/** The share definitions Samba should serve, with `change` applied as if it
 *  were already in the database (plans preview a change before writing it). */
export async function desiredShareDefs(prisma: PrismaClient, change?: ShareChange, opts: { withoutUser?: string } = {}) {
  const rows = await prisma.share.findMany({
    include: { place: { select: { name: true, path: true } } },
    // A fixed order: the plan fingerprint and smb.conf must not depend on scan order.
    orderBy: { createdAt: 'asc' },
  })
  const shares = overlayShares(rows, change).filter(s => s.enabled && s.smb !== false)

  // Admins always have full access in the app: mirror that into Samba so an
  // admin can read/write every share without needing an explicit per-place grant.
  const adminLinux = await adminLinuxUsers(prisma)

  const uniqSorted = (xs: string[]) => [...new Set(xs)].sort()

  // Shares on a volume that is missing or waiting for Resume stay unavailable (#3).
  const holds = await prisma.volumeHold.findMany()

  const defs = []
  for (const s of shares) {
    const users = await resolveShareUsers(prisma, s.placeId)
    defs.push({
      name: effectiveSmbName(s, s.place.name),
      path: s.place.path,
      readOnly: s.readOnly,
      guestOk: s.guestOk,
      hidden: s.hidden,
      timeMachine: s.timeMachine ?? false,
      timeMachineMaxGb: s.timeMachineMaxGb ?? 0,
      validUsers: uniqSorted([...users.validUsers, ...adminLinux]),
      writeUsers: s.readOnly ? [] : uniqSorted([...users.writeUsers, ...adminLinux]),
      unavailable: holdFor(holds, s.place.path) !== null,
    })
  }
  return opts.withoutUser ? dropUserFromDefs(defs, opts.withoutUser) : defs
}

/** The NFS exports, with `change` applied as `desiredShareDefs` does. New files
 *  belong to the chosen account only while it may write to the place; else
 *  the export is read-only. */
export async function desiredNfsExports(prisma: PrismaClient, change?: ShareChange, opts: { withoutUser?: string } = {}) {
  const rows = await prisma.share.findMany({
    include: { place: { select: { name: true, path: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const shares = overlayShares(rows, change).filter(s => s.enabled && s.nfs)
  const adminLinux = await adminLinuxUsers(prisma)
  const holds = await prisma.volumeHold.findMany()
  const out = []
  for (const s of shares) {
    const parsed = parseNfsClients(s.nfsClients ?? '')
    if ('error' in parsed) continue
    const writers = new Set([...(await resolveShareUsers(prisma, s.placeId)).writeUsers, ...adminLinux])
    if (opts.withoutUser) writers.delete(opts.withoutUser)
    const owner = s.nfsWriteAs ?? ''
    out.push({
      path: s.place.path,
      clients: parsed.clients,
      writeAs: !s.readOnly && owner && writers.has(owner) ? owner : '',
      fsid: s.id,
      unavailable: holdFor(holds, s.place.path) !== null,
    })
  }
  return out
}

/** Who sees which share over SFTP, with `change` applied as `desiredShareDefs`
 *  does: everyone who can read it (admins included), writing where they may.
 *  The worker keeps only the accounts HSI made (no login shell). */
export async function desiredSftpUsers(prisma: PrismaClient, change?: ShareChange, opts: { withoutUser?: string } = {}) {
  const rows = await prisma.share.findMany({
    include: { place: { select: { name: true, path: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const shares = overlayShares(rows, change).filter(s => s.enabled && s.sftp)
  const adminLinux = await adminLinuxUsers(prisma)
  const holds = await prisma.volumeHold.findMany()
  // Turning off an account's network (Samba) access turns SFTP off as well.
  const optedOut = new Set((await prisma.user.findMany({ where: { sambaEnabled: false }, select: { username: true } })).map(u => u.username))
  const byUser = new Map<string, { name: string; path: string; write: boolean; unavailable: boolean }[]>()
  for (const s of shares) {
    const users = await resolveShareUsers(prisma, s.placeId)
    const writers = new Set([...users.writeUsers, ...adminLinux])
    const view = { name: effectiveSmbName(s, s.place.name), path: s.place.path, unavailable: holdFor(holds, s.place.path) !== null }
    for (const u of new Set([...users.validUsers, ...adminLinux])) {
      if (u === opts.withoutUser || optedOut.has(u)) continue
      byUser.set(u, [...(byUser.get(u) ?? []), { ...view, write: !s.readOnly && writers.has(u) }])
    }
  }
  return [...byUser.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([user, list]) => ({ user, shares: list.map(({ name, path, write, unavailable }) => ({ name, path, write, unavailable })) }))
}

// Share syncs and applied share plans run one at a time: a sync reading the
// database while a plan is between its smb.conf write and its database write
// would put the old state back.
let shareLock: Promise<unknown> = Promise.resolve()
export function withShareLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = shareLock.then(fn, fn)
  shareLock = run.catch(() => {})
  return run
}

/** Pushes the complete desired SMB state to the root-worker. Samba always
 *  reflects the current DB/permission state, no incremental diffing. */
export async function syncShares(prisma: PrismaClient): Promise<void> {
  await withShareLock(async () => {
    const settings = await currentSmbSettings(prisma)
    await requestSync('root.sharing.sync', { shares: await desiredShareDefs(prisma), settings,
      nfs: { exports: await desiredNfsExports(prisma) }, sftp: { users: await desiredSftpUsers(prisma) },
    })
    noteRenderedSmb(settings)
  })
}

/** Ensures the *filesystem* access layer for EVERY place that has write-users
 *  (not only SMB-shared ones): the `hsi-share` group's members + each place dir
 *  made group-writable/setgid. This is what lets the web file-manager write (it
 *  writes as the connecting Linux user, same as SMB) even without a share. Runs
 *  independently of Samba. */
export async function syncPlaceAccess(prisma: PrismaClient): Promise<void> {
  // Under the share lock: a user deletion removes its user from hsi-share in
  // its plan, and an older roster must not put it back.
  await withShareLock(() => syncPlaceAccessNow(prisma))
}

async function syncPlaceAccessNow(prisma: PrismaClient): Promise<void> {
  const places = await prisma.place.findMany({ select: { id: true, path: true } })
  const adminLinux = await adminLinuxUsers(prisma)
  const defs: { path: string; writeUsers: string[] }[] = []
  for (const p of places) {
    const users = await resolveShareUsers(prisma, p.id)
    const writeUsers = [...new Set([...users.writeUsers, ...adminLinux])]
    if (writeUsers.length) defs.push({ path: p.path, writeUsers })
  }
  await requestSync('root.sharing.placeAccess', { places: defs })
}

/**
 * Gives a new Place's folder to the share group (setgid, group-writable),
 * as the access layer does for Places with writers: without it, a folder
 * HSI made stays root's and nobody can write in it. Never fails the creation.
 */
export async function preparePlaceDir(path: string): Promise<void> {
  try {
    await requestSync('root.sharing.preparePlace', { path })
  } catch (err) {
    log.warn({ err, path }, "sharing: could not prepare the Place's folder (non-fatal)")
  }
}

/**
 * Sets up a new Place: its folder joins the share group, then the group's
 * roster is synced. Without the sync, nobody can write in the first Place of a
 * fresh install: the group was just created and has no member yet, admins
 * included. Never fails the creation.
 */
export async function setUpNewPlace(
  prisma: PrismaClient,
  path: string,
  deps: { prepare: (path: string) => Promise<void>; syncAccess: (prisma: PrismaClient) => Promise<void> } = { prepare: preparePlaceDir, syncAccess: syncPlaceAccess },
): Promise<void> {
  await deps.prepare(path)
  try {
    await deps.syncAccess(prisma)
  } catch (err) {
    log.warn({ err, path }, 'sharing: could not sync the share group after creating a Place (non-fatal)')
  }
}

/** For hooks riding on unrelated mutations (permission edits, role
 *  assignments…): sharing must never break those flows. Covers both the Samba
 *  config and the filesystem access layer. */
export async function syncSharesBestEffort(prisma: PrismaClient): Promise<void> {
  const results = await Promise.allSettled([syncShares(prisma), syncPlaceAccess(prisma)])
  for (const r of results) {
    if (r.status === 'rejected') log.warn({ err: r.reason }, 'sharing: sync failed (non-fatal)')
  }
}
