import { i18n } from '../../i18n'

// The server's refusals people meet in these screens, in their language.
const KNOWN: Record<string, string> = {
  'A group with this name already exists': 'access.groups.taken',
  'This folder is already a place': 'access.places.taken',
  'Path is not a directory': 'access.places.notFolder',
  'Path does not exist': 'access.places.missing',
}

export function accessError(e: unknown): string {
  const message = (e as Error).message
  const key = KNOWN[message]
  return key ? i18n.global.t(key) : message
}
