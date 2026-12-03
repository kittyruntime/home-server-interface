import { z } from 'zod'
import { natsSubscribe } from '../nats'
import { recordInApp, type NotificationEvent } from './notifications'
import { log } from '../utils/log'

// Virtual machines (root worker, vm.go): started, stopped and crashed become
// in-app notifications; a crash is a warning.

const zVmEvent = z.object({ name: z.string().min(1) })

export function vmNotice(subject: string, payload: unknown, now: Date): NotificationEvent | null {
  const parsed = zVmEvent.safeParse(payload)
  if (!parsed.success) return null
  const name = parsed.data.name
  const kinds: Record<string, { type: NotificationEvent['type']; severity: NotificationEvent['severity']; message: string }> = {
    'events.vm.started': { type: 'vm.started', severity: 'info', message: `VM ${name} started` },
    'events.vm.stopped': { type: 'vm.stopped', severity: 'info', message: `VM ${name} stopped` },
    'events.vm.crashed': { type: 'vm.crashed', severity: 'warning', message: `VM ${name} stopped unexpectedly` },
  }
  const k = kinds[subject]
  if (!k) return null
  return { type: k.type, severity: k.severity, source: 'vm', target: name, message: k.message, time: now.toISOString() }
}

export function startVmEvents(): void {
  void (async () => {
    try {
      for await (const msg of natsSubscribe('events.vm.>')) {
        let payload: unknown
        try { payload = msg.json() } catch { continue }
        const notice = vmNotice(msg.subject, payload, new Date())
        if (notice) {
          void recordInApp({ severity: notice.severity, source: notice.source, target: notice.target, message: notice.message, eventType: notice.type })
            .catch(err => log.warn({ err }, 'vm-events: could not record a notification'))
        }
      }
    } catch (err) {
      log.error({ err }, 'vm-events: the subscription ended')
    }
  })()
}
