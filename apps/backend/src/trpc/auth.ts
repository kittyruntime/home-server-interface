import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'
import { log } from '../utils/log'

const DEV_SECRET = 'dev-secret'
const isProd = process.env.NODE_ENV === 'production'

// In production, refuse to start with a missing or weak signing key rather than
// silently falling back to a public default that would let anyone forge tokens.
if (isProd && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32)) {
  throw new Error(
    '[security] JWT_SECRET must be set to a strong value (>= 32 chars) in production. ' +
    'Refusing to start with an insecure signing key. The install script generates one for you.',
  )
}
if (!process.env.JWT_SECRET) {
  log.warn(
    'JWT_SECRET is not set; using an insecure development default. ' +
    'Set JWT_SECRET in your environment before deploying to production.',
  )
}

export const JWT_SECRET = process.env.JWT_SECRET ?? DEV_SECRET

export interface TokenPayload {
  userId: string
  isAdmin: boolean
  isUserManager: boolean
  capabilities: string[]
  mustChangePassword: boolean
  jti: string
  /** When it was signed, in seconds. */
  iat?: number
}

export function signToken(
  userId: string,
  isAdmin: boolean,
  isUserManager: boolean,
  capabilities: string[],
  mustChangePassword: boolean,
): string {
  const jti = crypto.randomUUID()
  return jwt.sign({ userId, isAdmin, isUserManager, capabilities, mustChangePassword, jti }, JWT_SECRET, { expiresIn: '7d' })
}

export function verifyToken(token: string): TokenPayload {
  const payload = jwt.verify(token, JWT_SECRET) as TokenPayload & { purpose?: string }
  // A setup session (#12) only opens setup.createAdmin, never a login.
  if (payload.purpose) throw new Error('not a session token')
  return payload
}

// ── First-run setup session (#12) ────────────────────────────────────────────
// Minted once the one-time setup token checks out; short-lived, and accepted
// only by setup.createAdmin.
export function signSetupSession(): string {
  return jwt.sign({ purpose: 'setup', jti: crypto.randomUUID() }, JWT_SECRET, { expiresIn: '30m' })
}

export function verifySetupSession(token: string): void {
  const payload = jwt.verify(token, JWT_SECRET) as { purpose?: string }
  if (payload.purpose !== 'setup') throw new Error('not a setup session')
}

// ── File access tokens ────────────────────────────────────────────────────────
// Short-lived, single-path-scoped tokens for the `<img>`/`<video>`/download
// URLs that have to carry auth in the query string (can't set an Authorization
// header on those tags). Minted just-in-time via fs.createFileToken, never the
// long-lived session JWT: keeps that 7-day full-account credential out of
// URLs, browser history, and server access logs.
export interface FileTokenPayload {
  userId: string
  path: string
  scope: 'file-read'
}

export function signFileToken(userId: string, path: string): string {
  return jwt.sign({ userId, path, scope: 'file-read' }, JWT_SECRET, { expiresIn: '15m' })
}

export function verifyFileToken(token: string): FileTokenPayload {
  const payload = jwt.verify(token, JWT_SECRET) as FileTokenPayload
  if (payload.scope !== 'file-read') throw new Error('Invalid token scope')
  return payload
}

// ── Wallpaper image tokens ───────────────────────────────────────────────────
// Same rationale as the file-read tokens above: the desktop background's
// CSS background-image URL can't carry an Authorization header, so a
// short-lived token scoped to "this user's wallpaper, nothing else" is
// minted on demand instead of putting the session JWT in that URL.
export interface WallpaperTokenPayload {
  userId: string
  scope: 'wallpaper-read'
}

export function signWallpaperToken(userId: string): string {
  return jwt.sign({ userId, scope: 'wallpaper-read' }, JWT_SECRET, { expiresIn: '15m' })
}

export function verifyWallpaperToken(token: string): WallpaperTokenPayload {
  const payload = jwt.verify(token, JWT_SECRET) as WallpaperTokenPayload
  if (payload.scope !== 'wallpaper-read') throw new Error('Invalid token scope')
  return payload
}

// ── Share access tokens ───────────────────────────────────────────────────────
// Minted after a public share link is unlocked (password entered). Scopes the
// bearer to ONE ShareLink for a short window, so folder listing and downloads
// on a password-protected link don't re-send the password in every URL.
export interface ShareTokenPayload {
  shareLinkId: string
  scope: 'share'
}

export function signShareToken(shareLinkId: string): string {
  return jwt.sign({ shareLinkId, scope: 'share' }, JWT_SECRET, { expiresIn: '30m' })
}

export function verifyShareToken(token: string): ShareTokenPayload {
  const payload = jwt.verify(token, JWT_SECRET) as ShareTokenPayload
  if (payload.scope !== 'share') throw new Error('Invalid token scope')
  return payload
}

// ── In-memory token blacklist ─────────────────────────────────────────────────
// Holds JTIs of logged-out tokens until they expire.
// Lost on restart, acceptable since restarts already invalidate all jobs.

// Session tokens live at most 7 days (signToken): an entry older than that
// guards a token that would be rejected as expired anyway.
const BLACKLIST_TTL_MS = 7 * 24 * 60 * 60 * 1000
const blacklist = new Map<string, number>()

export function blacklistToken(jti: string): void {
  const now = Date.now()
  for (const [id, until] of blacklist) if (until <= now) blacklist.delete(id)
  blacklist.set(jti, now + BLACKLIST_TTL_MS)
}

export function isTokenBlacklisted(jti: string): boolean {
  return blacklist.has(jti)
}
