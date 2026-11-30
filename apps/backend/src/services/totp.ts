import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto'

// TOTP (RFC 6238): HMAC-SHA1, 6 digits, 30 second steps, what every
// authenticator app reads from an otpauth:// URI.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const STEP_MS = 30_000
const DIGITS = 6

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=-]/g, '')
  let bits = 0, value = 0
  const out: number[] = []
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch)
    if (i < 0) throw new Error('invalid base32')
    value = (value << 5) | i
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(counter))
  const mac = createHmac('sha1', key).update(msg).digest()
  const offset = mac[mac.length - 1]! & 15
  const n = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS
  return String(n).padStart(DIGITS, '0')
}

export function totpAt(key: Buffer, timeMs: number): string {
  return hotp(key, Math.floor(timeMs / STEP_MS))
}

/**
 * The step a code matches, from the one before to the one after now (a clock
 * a little off), and only after lastStep: a code is never accepted twice.
 */
export function matchTotp(key: Buffer, code: string, nowMs: number, lastStep: number | null): number | null {
  const c = code.replace(/\s/g, '')
  if (!/^\d{6}$/.test(c)) return null
  const now = Math.floor(nowMs / STEP_MS)
  for (const step of [now - 1, now, now + 1]) {
    if (lastStep != null && step <= lastStep) continue
    if (hotp(key, step) === c) return step
  }
  return null
}

/** A new secret: 20 random bytes, in base32. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20))
}

export function otpauthUri(issuer: string, account: string, secret: string): string {
  const i = encodeURIComponent(issuer)
  return `otpauth://totp/${i}:${encodeURIComponent(account)}?secret=${secret}&issuer=${i}&algorithm=SHA1&digits=${DIGITS}&period=30`
}

// Recovery codes: no 0/o, 1/l to misread.
const CODE_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'

export function newRecoveryCodes(n = 10): string[] {
  const codes = new Set<string>()
  while (codes.size < n) {
    let c = ''
    for (let i = 0; i < 10; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
    codes.add(`${c.slice(0, 5)}-${c.slice(5)}`)
  }
  return [...codes]
}

export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code.toLowerCase().replace(/[\s-]/g, '')).digest('hex')
}
