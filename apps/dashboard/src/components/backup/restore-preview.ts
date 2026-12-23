// Configuration restore (#1): wording of the preview and of what is left to do
// after a restore. No Vue imports, so it is tested directly.
import { tr } from '../../lib/tr.ts'

export type BackupInfo = { hsiVersion?: string; createdAt?: string; hostname?: string }
export type BackupContents = { users: number; groups: number; places: number; shares: number; connectors: number; apps: string[]; volumes: number }

export function backupLine(b: BackupInfo, format: 1 | 2, locale?: string): string {
  if (format === 1) return tr('texts.olderBackup', 'An older backup (database only)')
  const parts = [`HSI ${b.hsiVersion ?? '?'}`]
  if (b.createdAt) parts.push(new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(b.createdAt)))
  if (b.hostname) parts.push(tr('texts.fromHost', `from ${b.hostname}`, { p0: b.hostname }))
  return parts.join(', ')
}

const count = (key: string, n: number, one: string, many: string) => tr(`restoreCount.${key}`, `${n} ${n === 1 ? one : many}`, { n }, n)

export function contentsLine(c: BackupContents): string {
  const apps = count('apps', c.apps.length, 'app', 'apps') + (c.apps.length ? ` (${c.apps.join(', ')})` : '')
  return [
    count('accounts', c.users, 'account', 'accounts'), count('groups', c.groups, 'group', 'groups'), count('places', c.places, 'Place', 'Places'),
    count('shares', c.shares, 'share', 'shares'), count('connectors', c.connectors, 'notification connector', 'notification connectors'),
    apps, count('volumes', c.volumes, 'volume description', 'volume descriptions'),
  ].join(', ')
}

/** What a restore leaves to do, as message keys: shown after the restart until dismissed. */
export const FOLLOW_UPS = [
  { text: 'restoreNext.do1', href: '/?app=storage', label: 'restoreNext.open1' },
  { text: 'restoreNext.do2', href: '/?app=apps', label: 'restoreNext.open2' },
  { text: 'restoreNext.do3', href: '/?app=settings', label: 'restoreNext.open3' },
]
