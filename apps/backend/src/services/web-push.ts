import { generateVAPIDKeys, sendNotification } from 'web-push'
import { prisma } from '@app/database'
import { decryptSecret, encryptSecret, secretsKey } from './secrets'
import { log } from '../utils/log'

// Push notifications to the devices a user turned them on for (Web Push,
// VAPID). A device receives what its user sees in the bell: global alerts and
// their own task results. The content goes encrypted through the browser's
// own push service; HSI only ever posts to those services.

// The browsers' push services. An endpoint elsewhere is refused: the server
// would otherwise post to any address a client gives it.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/, /^push\.services\.mozilla\.com$/,
  /^(web\.)?push\.apple\.com$/, /\.push\.apple\.com$/,
  /\.notify\.windows\.com$/,
]

export function pushEndpointAllowed(endpoint: string): boolean {
  let u: URL
  try { u = new URL(endpoint) } catch { return false }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  return PUSH_HOSTS.some(re => re.test(u.hostname))
}

type Row = { severity: string; source: string; target: string; message: string; eventType: string; userId?: string | null; link?: string | null }

/** What the device shows: a short title by kind, the message, where a tap leads. */
export function pushPayload(n: Row): { title: string; body: string; url: string; tag: string } {
  const what = n.target || n.source
  const title =
    n.eventType === 'alert.cleared' ? `Resolved: ${what}`
    : n.eventType === 'task.completed' ? `Finished: ${what}`
    : n.eventType === 'task.failed' ? `Failed: ${what}`
    : n.severity === 'critical' ? `Critical alert: ${what}`
    : `Alert: ${what}`
  const body = (n.message || n.source).slice(0, 300)
  return { title: title.slice(0, 120), body, url: '/?app=activity', tag: `${n.source}:${n.target}`.slice(0, 120) }
}

let keys: { publicKey: string; privateKey: string } | null = null

/** The server's VAPID key pair, made once; null without HSI_SECRETS_KEY. */
export async function vapidKeys(): Promise<{ publicKey: string; privateKey: string } | null> {
  if (keys) return keys
  if (secretsKey() === null) return null
  const row = await prisma.pushKeys.findUnique({ where: { id: 'default' } })
  if (row) {
    try {
      keys = { publicKey: row.publicKey, privateKey: decryptSecret(row.privateKey) }
      return keys
    } catch {
      // Another secrets key: the subscriptions made with the old pair are useless.
      await prisma.pushSubscription.deleteMany({})
      await prisma.pushKeys.delete({ where: { id: 'default' } })
    }
  }
  const made = generateVAPIDKeys()
  await prisma.pushKeys.create({ data: { id: 'default', publicKey: made.publicKey, privateKey: encryptSecret(made.privateKey) } })
  keys = made
  return keys
}

// The contact a push service may use about the sender: the project, no person.
const VAPID_SUBJECT = 'https://github.com/kittyruntime/home-server-interface'

/** Sends one notification to the devices of whoever sees it in the bell. */
export async function pushNotification(n: Row, onlyUserId?: string): Promise<number> {
  const k = await vapidKeys()
  if (!k) return 0
  const where = onlyUserId ? { userId: onlyUserId } : n.userId ? { userId: n.userId } : {}
  const subs = await prisma.pushSubscription.findMany({ where })
  if (!subs.length) return 0
  const payload = JSON.stringify(pushPayload(n))
  let sent = 0
  await Promise.all(subs.map(async s => {
    try {
      await sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, {
        vapidDetails: { subject: VAPID_SUBJECT, publicKey: k.publicKey, privateKey: k.privateKey },
        TTL: 24 * 3600,
        urgency: n.severity === 'critical' ? 'high' : 'normal',
        timeout: 10_000,
      })
      sent++
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode
      if (status === 404 || status === 410) {
        await prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => {})
      } else {
        log.warn({ err: (e as Error).message, status }, 'push: a notification could not be sent')
      }
    }
  }))
  return sent
}
