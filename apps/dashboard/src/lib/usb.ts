import { onBeforeUnmount, onMounted, ref } from 'vue'
import { trpc } from './trpc'

// USB drives plugged into the server (root worker, removable.go): mounted in
// one click under /media/hsi, ejected before they are unplugged.

export type UsbDrive = Awaited<ReturnType<typeof trpc.storage.removable.query>>['drives'][number]
export type UsbPart = UsbDrive['parts'][number]

/** Where HSI mounts the drives (the worker says it; this until it did). */
export const USB_ROOT = '/media/hsi'

const under = (path: string, root: string) => path === root || path.startsWith(root.replace(/\/$/, '') + '/')

export function usbDriveName(d: UsbDrive): string {
  return d.parts.find(p => p.label)?.label || d.model || d.name
}

/** The filesystems HSI mounted under its folder, with the drive they are on. */
export function usbMounted(drives: UsbDrive[], root: string): Array<{ disk: string; name: string; path: string }> {
  return drives.flatMap(d => d.parts.filter(p => p.mountpoint && under(p.mountpoint, root))
    .map(p => ({ disk: d.name, name: p.label || d.model || p.name, path: p.mountpoint })))
}

export function usbDiskOf(drives: UsbDrive[], device: string): UsbDrive | null {
  return drives.find(d => d.name === device || d.parts.some(p => p.name === device)) ?? null
}

/** What can be done with a filesystem of a drive: mount it, nothing (mounted
 *  by HSI, or elsewhere by a volume), or nothing because HSI cannot. */
export type UsbPartState = 'mountable' | 'mounted' | 'elsewhere' | 'unsupported' | 'no-driver'

export function usbPartState(p: UsbPart, root: string): UsbPartState {
  if (p.mountpoint) return under(p.mountpoint, root) ? 'mounted' : 'elsewhere'
  if (p.unsupported === 'fstype') return 'unsupported'
  if (p.unsupported === 'ntfs-driver') return 'no-driver'
  return 'mountable'
}

/** The worker refuses to eject a drive with a filesystem mounted outside its
 *  folder (a volume made on it): no Eject there. */
export function usbEjectable(d: UsbDrive, root: string): boolean {
  return !d.parts.some(p => p.mountpoint && !under(p.mountpoint, root))
}

// One click: the plan is previewed and applied at once, with no review
// dialog. The audit log still records it.
async function runPlan(op: 'removable.mount' | 'removable.eject' | 'umount', input: Record<string, string>): Promise<Record<string, unknown>> {
  const preview = await trpc.storage.plan.mutate({ op, input })
  const res = await trpc.storage.execute.mutate({ op, input, fingerprint: preview.fingerprint })
  if (!res.ok) throw new Error(res.error || 'failed')
  return res.reply ?? {}
}

export async function mountUsb(device: string): Promise<string> {
  const reply = await runPlan('removable.mount', { device })
  return typeof reply.mountpoint === 'string' ? reply.mountpoint : ''
}

export async function ejectUsb(disk: string): Promise<void> {
  await runPlan('removable.eject', { disk })
}

/** Unmounts one filesystem HSI mounted, the drive staying plugged in. */
export async function unmountUsb(mountpoint: string): Promise<void> {
  await runPlan('umount', { mountpoint })
}

/** The USB drives, looked at again every few seconds while the view is open.
 *  `available` stays false when the server could not say (the card and the
 *  sidebar then show nothing). */
export function useUsbDrives(everyMs = 5000, enabled: () => boolean = () => true) {
  const drives = ref<UsbDrive[]>([])
  const automount = ref(false)
  const root = ref(USB_ROOT)
  const available = ref(false)
  const loaded = ref(false)
  let timer: ReturnType<typeof setInterval> | undefined
  async function refresh() {
    if (!enabled()) { drives.value = []; available.value = false; loaded.value = true; return }
    try {
      const r = await trpc.storage.removable.query()
      drives.value = r.drives
      automount.value = r.automount
      if (r.root) root.value = r.root
      available.value = true
    } catch {
      drives.value = []
      available.value = false
    } finally {
      loaded.value = true
    }
  }
  onMounted(() => {
    void refresh()
    timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, everyMs)
  })
  onBeforeUnmount(() => clearInterval(timer))
  return { drives, automount, root, available, loaded, refresh }
}
