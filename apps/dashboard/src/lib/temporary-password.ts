// Letters and digits one does not mistake for another when reading them out:
// no i, l, o, 0 or 1.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
// Bytes past the last whole run of the alphabet would favor its first letters.
const LIMIT = 256 - 256 % ALPHABET.length

/** A password to dictate or copy once, such as "k7mf-p3xa-9tqe". */
export function temporaryPassword(): string {
  let out = ''
  while (out.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < LIMIT && out.length < 12) out += ALPHABET[b % ALPHABET.length]
  }
  return out.replace(/(.{4})(?=.)/g, '$1-')
}
