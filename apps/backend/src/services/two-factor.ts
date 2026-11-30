import { randomBytes } from 'node:crypto'
import { TRPCError } from '@trpc/server'
import { decryptSecret, encryptSecret, secretsKey } from './secrets'
import { base32Decode, hashRecoveryCode, matchTotp, newRecoveryCodes, newTotpSecret, otpauthUri } from './totp'

// Two-step verification of the web sign-in: a code from an authenticator app
// (TOTP) after the password, or a recovery code once. File sharing (SMB,
// SFTP) and access tokens are not concerned: they never go through it.

type Row = { userId: string; secret: string; enabledAt: Date | null; lastStep: number | null; recoveryCodes: string }

/** The part of the Prisma client this service uses. */
export interface TwoFactorStore {
  userTwoFactor: {
    findUnique(args: { where: { userId: string } }): Promise<Row | null>
    upsert(args: { where: { userId: string }; create: Partial<Row> & { userId: string; secret: string }; update: Partial<Row> }): Promise<unknown>
    update(args: { where: { userId: string }; data: Partial<Row> }): Promise<unknown>
    updateMany(args: { where: { userId: string; lastStep?: number | null | { lt: number }; recoveryCodes?: string }; data: Partial<Row> }): Promise<{ count: number }>
    deleteMany(args: { where: { userId: string } }): Promise<unknown>
  }
}

const ISSUER = 'HSI'

function keyOf(row: Row): Buffer {
  return base32Decode(decryptSecret(row.secret))
}

export async function twoFactorEnabled(db: TwoFactorStore, userId: string): Promise<boolean> {
  const row = await db.userTwoFactor.findUnique({ where: { userId } })
  return !!row?.enabledAt
}

export async function twoFactorStatus(db: TwoFactorStore, userId: string): Promise<{ enabled: boolean; recoveryLeft: number; available: boolean }> {
  const row = await db.userTwoFactor.findUnique({ where: { userId } })
  return {
    enabled: !!row?.enabledAt,
    recoveryLeft: row?.enabledAt ? (JSON.parse(row.recoveryCodes) as string[]).length : 0,
    available: secretsKey() !== null,
  }
}

/** A new secret to scan; replaces an enrollment not confirmed. Refused once enabled. */
export async function startEnrollment(db: TwoFactorStore, userId: string, username: string, host: string): Promise<{ secret: string; uri: string }> {
  if (secretsKey() === null) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'HSI_SECRETS_KEY is missing from the backend configuration: run the installer again.' })
  }
  if (await twoFactorEnabled(db, userId)) {
    throw new TRPCError({ code: 'CONFLICT', message: 'Two-step verification is already on.' })
  }
  const secret = newTotpSecret()
  const stored = encryptSecret(secret)
  await db.userTwoFactor.upsert({
    where: { userId },
    create: { userId, secret: stored, enabledAt: null, lastStep: null, recoveryCodes: '[]' },
    update: { secret: stored, enabledAt: null, lastStep: null, recoveryCodes: '[]' },
  })
  return { secret, uri: otpauthUri(host ? `${ISSUER} (${host})` : ISSUER, username, secret) }
}

/** Turns it on with a first code from the app; gives the recovery codes, shown once. */
export async function confirmEnrollment(db: TwoFactorStore, userId: string, code: string, now = Date.now()): Promise<string[]> {
  const row = await db.userTwoFactor.findUnique({ where: { userId } })
  if (!row || row.enabledAt) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Start the setup again.' })
  const step = matchTotp(keyOf(row), code, now, null)
  if (step == null) throw new TRPCError({ code: 'BAD_REQUEST', message: 'This code is not the one the app shows. Check the time of the phone.' })
  const codes = newRecoveryCodes()
  await db.userTwoFactor.update({
    where: { userId },
    data: { enabledAt: new Date(now), lastStep: step, recoveryCodes: JSON.stringify(codes.map(hashRecoveryCode)) },
  })
  return codes
}

/**
 * Checks a code at sign-in or before a change: a TOTP code (each accepted
 * once), or a recovery code (used up). False when it matches neither.
 */
export async function verifyCode(db: TwoFactorStore, userId: string, code: string, now = Date.now()): Promise<boolean> {
  const row = await db.userTwoFactor.findUnique({ where: { userId } })
  if (!row?.enabledAt) return false
  // A secret that no longer decrypts (another secrets key) leaves the
  // recovery codes, which are only hashes.
  let key: Buffer | null = null
  try { key = keyOf(row) } catch { key = null }
  const step = key ? matchTotp(key, code, now, row.lastStep) : null
  if (step != null) {
    // Conditional on the step read: two requests with one code, one wins.
    const res = await db.userTwoFactor.updateMany({
      where: { userId, lastStep: row.lastStep == null ? null : { lt: step } },
      data: { lastStep: step },
    })
    return res.count === 1
  }
  const hashes = JSON.parse(row.recoveryCodes) as string[]
  const h = hashRecoveryCode(code)
  if (!hashes.includes(h)) return false
  // Conditional on the list read: a code used twice at once works once.
  const res = await db.userTwoFactor.updateMany({
    where: { userId, recoveryCodes: row.recoveryCodes },
    data: { recoveryCodes: JSON.stringify(hashes.filter(x => x !== h)) },
  })
  return res.count === 1
}

export async function regenerateRecoveryCodes(db: TwoFactorStore, userId: string): Promise<string[]> {
  const codes = newRecoveryCodes()
  await db.userTwoFactor.update({ where: { userId }, data: { recoveryCodes: JSON.stringify(codes.map(hashRecoveryCode)) } })
  return codes
}

export async function disableTwoFactor(db: TwoFactorStore, userId: string): Promise<void> {
  await db.userTwoFactor.deleteMany({ where: { userId } })
}

// ── Sign-in tickets ──────────────────────────────────────────────────────────
// After the password, a ticket (in memory, 5 minutes, 5 tries) stands for the
// account until its code comes. It is never a session.

const TICKET_TTL_MS = 5 * 60_000
const TICKET_TRIES = 5
const tickets = new Map<string, { userId: string; expires: number; tries: number }>()

/** A new ticket for the account; it replaces the one before, so tries never add up. */
export function createTicket(userId: string, now = Date.now()): string {
  for (const [k, v] of tickets) if (v.expires <= now || v.userId === userId) tickets.delete(k)
  const ticket = randomBytes(32).toString('base64url')
  tickets.set(ticket, { userId, expires: now + TICKET_TTL_MS, tries: 0 })
  return ticket
}

/** The account a ticket stands for, counting one try; null once expired or used up. */
export function takeTicketTry(ticket: string, now = Date.now()): string | null {
  const t = tickets.get(ticket)
  if (!t || t.expires <= now || t.tries >= TICKET_TRIES) {
    tickets.delete(ticket)
    return null
  }
  t.tries++
  return t.userId
}

export function dropTicket(ticket: string): void {
  tickets.delete(ticket)
}
