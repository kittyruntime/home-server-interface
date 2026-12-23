import { trpc } from './trpc'
import { tr } from './tr.ts'

// Push notifications on this device (Web Push): the service worker shows
// them, the server sends what this user sees in the bell.

export type PushState = 'unsupported' | 'insecure' | 'denied' | 'off' | 'on'

/** Why this browser can or cannot receive push, before asking anything. */
export function pushSupport(env: { secure: boolean; sw: boolean; push: boolean; notification: boolean }): 'unsupported' | 'insecure' | null {
  if (!env.secure) return 'insecure'
  if (!env.sw || !env.push || !env.notification) return 'unsupported'
  return null
}

/** The VAPID public key (base64url) as the bytes pushManager.subscribe takes. */
export function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4)
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/** A short name for this device, from the browser's own description. */
export function deviceLabel(ua: string): string {
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Win(64|32|NT)/.test(ua) ? 'PC' : /Linux/.test(ua) ? 'Linux' : ''
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  return os ? `${browser} on ${os}` : browser
}

function env() {
  return {
    secure: typeof window !== 'undefined' && window.isSecureContext,
    sw: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    push: typeof window !== 'undefined' && 'PushManager' in window,
    notification: typeof window !== 'undefined' && 'Notification' in window,
  }
}

async function registration(): Promise<ServiceWorkerRegistration> {
  return (await navigator.serviceWorker.getRegistration('/')) ?? navigator.serviceWorker.register('/sw.js', { scope: '/' })
}

export async function pushState(): Promise<PushState> {
  const why = pushSupport(env())
  if (why) return why
  if (Notification.permission === 'denied') return 'denied'
  const reg = await navigator.serviceWorker.getRegistration('/')
  const sub = await reg?.pushManager.getSubscription()
  return sub ? 'on' : 'off'
}

export async function enablePush(): Promise<PushState> {
  const why = pushSupport(env())
  if (why) return why
  if (await Notification.requestPermission() !== 'granted') return 'denied'
  const { publicKey } = await trpc.push.key.query()
  if (!publicKey) throw new Error(tr('texts.pushUnavailable', 'Push notifications are unavailable on this server.'))
  const reg = await registration()
  await navigator.serviceWorker.ready
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) })
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } }
  await trpc.push.subscribe.mutate({ endpoint: json.endpoint, keys: json.keys, label: deviceLabel(navigator.userAgent) })
  return 'on'
}

export async function disablePush(): Promise<PushState> {
  const reg = await navigator.serviceWorker.getRegistration('/')
  const sub = await reg?.pushManager.getSubscription()
  if (sub) {
    await trpc.push.unsubscribe.mutate({ endpoint: sub.endpoint }).catch(() => {})
    await sub.unsubscribe()
  }
  return 'off'
}
