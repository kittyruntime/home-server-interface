import { tr } from './tr.ts'

// Why a catalog was refused or could not be read, as the server words it, in
// the interface's language; anything else shows as sent.
const KNOWN: [key: string, pattern: RegExp][] = [
  ['signature', /^the catalog signature does not match$/],
  ['unreachable', /^the catalog cannot be reached \((?<why>.*)\)$/],
  ['status', /^\S+ answered (?<code>\d+)$/],
  ['notCatalog', /^the catalog index (is not JSON|is not an object|has no|lists no)/],
  ['format', /^catalog index format \S+ is not supported/],
  ['noApp', /^the catalog lists no app this HSI can install(?<why>.*)$/],
  ['tooLarge', /^the catalog is too large$/],
  ['older', /^the catalog is older than/],
  ['redirects', /^the address of the catalog redirects too many times$/],
  ['leavesHttps', /^the catalog is not signed and its address leads out of HTTPS$/],
  ['needsKey', /^A catalog read over plain HTTP must be signed/],
  ['badKey', /^This is not an ed25519 public key$/],
  ['nameTaken', /^A catalog with this name already exists$/],
  ['already', /^This catalog is already there$/],
  ['public', /^This is the public catalog/],
]

export function catalogError(message: string): string {
  for (const [key, re] of KNOWN) {
    const m = re.exec(message)
    if (m) return tr(`catalogs.error.${key}`, message, m.groups)
  }
  return message
}
