import { onBeforeUnmount, onMounted, ref } from 'vue'
import { trpc } from './trpc'

// USB drives plugged into the server (root worker, removable.go): mounted in
// one click under /media/hsi, ejected before they are unplugged.

export type UsbDrive = Awaited<ReturnType<typeof trpc.storage.removable.query>>['drives'][number]

export function usbDriveName(d: UsbDrive): string {
  return d.parts.find(p => p.label)?.label || d.model || d.name
}

export function usbMounted(drives: UsbDrive[]): Array<{ disk: string; name: string; path: string }> {
  return drives.flatMap(d => d.parts.filter(p => p.mountpoint).map(p => ({ disk: d.name, name: p.label || d.model || p.name, path: p.mountpoint })))
}

export function usbDiskOf(drives: UsbDrive[], device: string): UsbDrive | null {
  return drives.find(d => d.name === device || d.parts.some(p => p.name === device)) ?? null
}

// One click: the plan is previewed and applied at once, with no review
// dialog. The audit log still records it.
async function runUsb(op: 'removable.mount' | 'removable.eject', input: Record<string, string>): Promise<Record<string, unknown>> {
  const preview = await trpc.storage.plan.mutate({ op, input })
  const res = await trpc.storage.execute.mutate({ op, input, fingerprint: preview.fingerprint })
  if (!res.ok) throw new Error(res.error || 'failed')
  return res.reply ?? {}
}

export async function mountUsb(device: string): Promise<string> {
  const reply = await runUsb('removable.mount', { device })
  return typeof reply.mountpoint === 'string' ? reply.mountpoint : ''
}

export async function ejectUsb(disk: string): Promise<void> {
  await runUsb('removable.eject', { disk })
}

/** The USB drives, looked at again every few seconds while the view is open. */
export function useUsbDrives(everyMs = 5000, enabled: () => boolean = () => true) {
  const drives = ref<UsbDrive[]>([])
  const automount = ref(false)
  const loaded = ref(false)
  let timer: ReturnType<typeof setInterval> | undefined
  async function refresh() {
    if (!enabled()) { drives.value = []; loaded.value = true; return }
    try {
      const r = await trpc.storage.removable.query()
      drives.value = r.drives
      automount.value = r.automount
    } catch {
      drives.value = []
    } finally {
      loaded.value = true
    }
  }
  onMounted(() => {
    void refresh()
    timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, everyMs)
  })
  onBeforeUnmount(() => clearInterval(timer))
  return { drives, automount, loaded, refresh }
}
