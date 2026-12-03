import { z } from 'zod'
import { natsSubscribe } from '../nats'
import { recordInApp, type NotificationEvent } from './notifications'
import { log } from '../utils/log'

// USB drives (root worker, removable.go): each drive plugged in, mounted on
// its own, or unplugged becomes an in-app notification. It is recorded
// directly, not through the rules: the default rule keeps warnings and up, and
// a drive plugged in is no alert to send to a webhook.

const zUsbEvent = z.object({
  drive: z.string().min(1),
  model: z.string().default(''),
  labels: z.array(z.string()).default([]),
  mountpoints: z.array(z.string()).optional(),
})

export function removableNotice(subject: string, payload: unknown, now: Date): NotificationEvent | null {
  const parsed = zUsbEvent.safeParse(payload)
  if (!parsed.success) return null
  const e = parsed.data
  const name = e.labels[0] || e.model || e.drive
  let message: string
  if (subject === 'events.removable.added') message = `USB drive ${name} plugged in`
  else if (subject === 'events.removable.mounted') message = `USB drive ${name} mounted on ${(e.mountpoints ?? []).join(', ')}`
  else if (subject === 'events.removable.removed') message = `USB drive ${name} unplugged`
  else return null
  return { type: 'device.attached', severity: 'info', source: 'storage.usb', target: e.drive, message, time: now.toISOString() }
}

export function startRemovableEvents(): void {
  void (async () => {
    try {
      for await (const msg of natsSubscribe('events.removable.>')) {
        let payload: unknown
        try { payload = msg.json() } catch { continue }
        const notice = removableNotice(msg.subject, payload, new Date())
        if (notice) {
          void recordInApp({ severity: notice.severity, source: notice.source, target: notice.target, message: notice.message, eventType: notice.type })
            .catch(err => log.warn({ err }, 'removable-events: could not record a notification'))
        }
      }
    } catch (err) {
      log.error({ err }, 'removable-events: the subscription ended')
    }
  })()
}
