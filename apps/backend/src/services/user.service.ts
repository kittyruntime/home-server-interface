import bcrypt from 'bcryptjs'
import { TRPCError } from '@trpc/server'
import type { PrismaClient } from '@app/database'
import { requestSync } from '../worker'
import { log } from '../utils/log'

// System account names that may never be claimed as an HSI username, since
// the username doubles as the backing Linux/Samba account. "admin" is
// deliberately excluded: it's a valid (and commonly used) HSI username.
export const RESERVED_USERNAMES = new Set(['root', 'daemon', 'bin', 'sys', 'nobody', 'www-data'])

export const userSelect = {
  id: true,
  username: true,
  displayName: true,
  isAdmin: true,
  isUserManager: true,
  sambaEnabled: true,
  createdAt: true,
  capabilities: { select: { capability: true } },
} as const

// A username must be a valid Linux account name so it can back the user's
// Linux + Samba (SMB) account. Enforced at the API boundary (user.create).
export const reLinuxUsername = /^[a-z_][a-z0-9_-]{0,31}$/

/** Refuses a reserved or taken username. */
export async function assertCreatable(prisma: PrismaClient, username: string): Promise<void> {
  if (RESERVED_USERNAMES.has(username))
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'That username is reserved' })
  const existing = await prisma.user.findUnique({ where: { username } })
  if (existing) throw new TRPCError({ code: 'CONFLICT', message: 'Username already taken' })
}

/** The HSI user row only; the Linux/Samba account is handled by the caller. */
export async function createUserRecord(
  prisma: PrismaClient,
  input: { username: string; password: string; displayName?: string },
  flags: { isAdmin?: boolean } = {},
) {
  const hashedPassword = await bcrypt.hash(input.password, 12)
  return prisma.user.create({
    data: {
      username: input.username,
      password: hashedPassword,
      displayName: input.displayName ?? null,
      ...(flags.isAdmin ? { isAdmin: true, mustChangePassword: false } : {}),
    },
    select: userSelect,
  })
}

/** Whether password is the user's current one (bcrypt). */
/** False for a wrong password, and for a user deleted while their session lives on. */
export async function verifyPassword(prisma: PrismaClient, userId: string, password: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true } })
  return user ? bcrypt.compare(password, user.password) : false
}

/**
 * One's own password. Every session opened with the old one ends: the caller
 * signs a new one for whoever asked. Access tokens stay, they are listed and
 * revoked on their own page.
 */
export async function changePassword(
  prisma: PrismaClient,
  userId: string,
  currentPassword: string,
  newPassword: string,
  sync: typeof syncSystemPassword = syncSystemPassword,
) {
  const wrong = () => new TRPCError({ code: 'FORBIDDEN', message: 'Current password is incorrect' })
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, username: true, password: true } })
  if (!user || !(await bcrypt.compare(currentPassword, user.password))) throw wrong()
  const newHashed = await bcrypt.hash(newPassword, 12)
  const { count } = await prisma.user.updateMany({
    // Only over the password just checked: one an administrator reset in the
    // meantime is never written over by whoever knew the old one.
    where: { id: userId, password: user.password },
    // A changed password can never leave mustChangePassword set: that flag only
    // ever means "still on the value it was created with".
    data: { password: newHashed, mustChangePassword: false, sessionsSince: new Date() },
  })
  if (!count) throw wrong()
  void sync(prisma, userId, newPassword)
  // Wall displays sign in with their own links: a new password, often meant to
  // shut out whoever knew the old one, stops them too.
  await prisma.dashboardWall.deleteMany({ where: { ownerId: userId } })
  // Push notifications too: each device turns them on again once signed in.
  await prisma.pushSubscription.deleteMany({ where: { userId } })
  return { id: user.id, username: user.username }
}

/**
 * A new password set by an administrator for someone who lost theirs. It is
 * temporary (to change at the next sign-in, unless told otherwise), and every
 * session opened with the old one ends, as do the access tokens made from
 * them: whoever knew the password may have made one. `network` says whether the network
 * password followed; null when the account has no network access.
 */
export async function resetPassword(
  prisma: PrismaClient, userId: string, password: string, mustChange: boolean,
  sync: typeof syncSystemPassword = syncSystemPassword,
): Promise<{ network: boolean | null }> {
  const hash = await bcrypt.hash(password, 12)
  const { sambaEnabled } = await prisma.user.update({
    where: { id: userId },
    data: { password: hash, mustChangePassword: mustChange, sessionsSince: new Date() },
    select: { sambaEnabled: true },
  })
  // After the sessions, so that none of them makes a new one in between.
  await prisma.apiToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } })
  // As when one changes it oneself.
  await prisma.dashboardWall.deleteMany({ where: { ownerId: userId } })
  await prisma.pushSubscription.deleteMany({ where: { userId } })
  const written = await sync(prisma, userId, password)
  return { network: sambaEnabled ? written : null }
}

/** NAS-style single password: pushes the plaintext to the root-worker which
 *  sets it on the Linux account (chpasswd; the shell stays /sbin/nologin, no
 *  login access) and the Samba account (smbpasswd). Called at the only
 *  moments plaintext exists: user creation, password change, and login
 *  (login backfills accounts that predate this feature). Best-effort by
 *  design: a sync failure must never break the calling flow. */
export async function syncSystemPassword(
  prisma: PrismaClient,
  userId: string,
  plainPassword: string,
): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { username: true, sambaEnabled: true },
    })
    if (!user?.username) return false
    // Ensure the backing Linux account exists before setting its password. The
    // username IS the Linux/Samba account, but the account may not exist yet,
    // e.g. the seeded `admin`, or any user whose row predates this identity
    // model. chpasswd/smbpasswd both require an existing Unix account, so
    // create it first. The worker's create is idempotent (useradd exit 9 =
    // already exists → treated as success).
    if (reLinuxUsername.test(user.username)) {
      await requestSync('root.linux.user.create', { username: user.username })
    }
    const res = await requestSync<{ linuxOk?: boolean; smbOk?: boolean; smbSkipped?: boolean }>(
      'root.sharing.setPassword',
      { linuxUsername: user.username, password: plainPassword, skipSamba: !user.sambaEnabled },
    )
    // The worker replies ok even when a sub-step fails (best-effort). Surface a
    // partial failure so "can't connect to SMB" is diagnosable from the logs
    // instead of silent: the most common cause of Samba auth being refused.
    // Skipped-by-choice (sambaEnabled=false) is not a failure, don't warn on it.
    if (res?.smbOk === false && !res.smbSkipped) {
      log.warn(
        { username: user.username },
        'password-sync: Samba password NOT set: smbpasswd failed (is samba installed, and does the Linux account exist?). ' +
          'SMB auth will be refused for this user until this succeeds.',
      )
    }
    if (res?.linuxOk === false) {
      log.warn({ username: user.username }, 'password-sync: Linux password NOT set: chpasswd failed')
    }
    return sambaPasswordWritten(res ?? {})
  } catch (e) {
    log.warn({ err: e }, 'password-sync failed (non-fatal)')
    return false
  }
}

/** The Samba password was set by this sync (skipped is not written). */
export function sambaPasswordWritten(res: { smbOk?: boolean; smbSkipped?: boolean }): boolean {
  return res.smbOk === true
}

export type IdentityStatus = {
  userId: string
  username: string
  displayName: string | null
  isAdmin: boolean
  linuxExists: boolean
  uid?: number
  gid?: number
  groups?: string[]
  sambaEnabled: boolean
  sambaExists: boolean
  /** Human-readable summary of the one thing worth flagging, if any, or null when
   *  Linux/Samba state matches what HSI expects. Kept server-side so the
   *  reconciliation rule lives in one place, not duplicated into the frontend. */
  issue: string | null
}

function describeIssue(u: {
  linuxExists: boolean; sambaEnabled: boolean; sambaExists: boolean
}): string | null {
  if (!u.linuxExists) return 'No Linux account: password sync has never succeeded for this user.'
  if (u.sambaEnabled && !u.sambaExists) return 'Samba enabled, but no Samba account exists yet; it will sync on next login or password change.'
  if (!u.sambaEnabled && u.sambaExists) return 'Samba disabled, but a Samba account still exists; see https://kittyruntime.github.io/home-server-interface/guide/manage-without-hsi/ to remove it.'
  return null
}

/** Real OS-level identity for every HSI user, alongside what HSI itself expects:
 *  the "Account / HSI identity / Linux identity / Samba identity" view. One batch
 *  call to the root-worker rather than one per user. */
export async function getIdentityStatus(prisma: PrismaClient): Promise<IdentityStatus[]> {
  const users = await prisma.user.findMany({
    select: { id: true, username: true, displayName: true, isAdmin: true, sambaEnabled: true },
    orderBy: { createdAt: 'asc' },
  })
  const linuxUsers = users.filter(u => reLinuxUsername.test(u.username))
  let infos: Array<{
    username: string; linuxExists: boolean; uid?: number; gid?: number
    groups?: string[]; sambaExists: boolean
  }> = []
  try {
    const res = await requestSync<{ users: typeof infos }>(
      'root.linux.user.info',
      { usernames: linuxUsers.map(u => u.username) },
    )
    infos = res.users
  } catch {
    // Worker unreachable: fall through with linuxExists:false for everyone below,
    // which correctly reads as "can't confirm" rather than a thrown error.
  }
  const byUsername = new Map(infos.map(i => [i.username, i]))

  return users.map(u => {
    const info = byUsername.get(u.username)
    const linuxExists = info?.linuxExists ?? false
    const sambaExists = info?.sambaExists ?? false
    return {
      userId: u.id,
      username: u.username,
      displayName: u.displayName,
      isAdmin: u.isAdmin,
      linuxExists,
      uid: info?.uid,
      gid: info?.gid,
      groups: info?.groups,
      sambaEnabled: u.sambaEnabled,
      sambaExists,
      issue: describeIssue({ linuxExists, sambaEnabled: u.sambaEnabled, sambaExists }),
    }
  })
}
