import { onBeforeUnmount, onMounted, ref } from 'vue'
import { trpc } from './trpc'

// Virtual machines (root worker, vm.go): read from libvirt, changed through
// the vm.* plans. Simple actions run in one click, like a USB mount.

export type VmList = Awaited<ReturnType<typeof trpc.vm.list.query>>
export type Vm = VmList['vms'][number]
export type VmUse = Awaited<ReturnType<typeof trpc.vm.stats.query>>['vms'][number]
export type VmAction = 'start' | 'shutdown' | 'reboot' | 'destroy' | 'screen'
export type VmOp = 'vm.start' | 'vm.shutdown' | 'vm.reboot' | 'vm.destroy' | 'vm.autostart' | 'vm.network'

export const INTERNAL_NETWORK = 'hsi-internal'

/** Bumped by the New VM button (shell header or window title); the VMs
 *  panel opens its create dialog when it changes. */
export const newVmRequest = ref(0)
/** VMs can run here (libvirt and KVM answer): the New VM button shows then. */
export const vmsAvailable = ref(false)

/** What can be done with a VM in its state; the screen only with VNC. */
export function vmActions(v: Vm): VmAction[] {
  switch (v.state) {
    case 'running':
      return [...(v.vnc ? ['screen' as const] : []), 'shutdown', 'reboot', 'destroy']
    case 'shut off':
    case 'crashed':
      return ['start']
    case 'paused':
    case 'in shutdown':
      return ['destroy']
    default:
      return []
  }
}

/** The main network: the first NIC that is not on the internal network. */
export function vmNetworkLabel(v: Vm): 'local' | 'nat' | 'internal' | 'other' | 'none' {
  if (!v.nics.length) return 'none'
  const main = v.nics.find(n => !(n.kind === 'network' && n.source === INTERNAL_NETWORK))
  if (!main) return 'internal'
  if (main.kind === 'bridge' || main.kind === 'direct') return 'local'
  if (main.kind === 'network' && main.source === 'default') return 'nat'
  return 'other'
}

/** Previewed and applied at once; the audit log still records it. */
export async function runVmOp(op: VmOp, input: Record<string, unknown>): Promise<void> {
  const preview = await trpc.storage.plan.mutate({ op, input })
  const res = await trpc.storage.execute.mutate({ op, input, fingerprint: preview.fingerprint })
  if (!res.ok) throw new Error(res.error || 'failed')
}

/** The VMs, read again every few seconds while the app is open. */
export function useVms(everyMs = 5000) {
  const data = ref<VmList | null>(null)
  const error = ref('')
  let timer: ReturnType<typeof setInterval> | undefined
  async function refresh() {
    try {
      data.value = await trpc.vm.list.query()
      vmsAvailable.value = data.value.availability.available
      error.value = ''
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    }
  }
  onMounted(() => {
    void refresh()
    timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, everyMs)
  })
  onBeforeUnmount(() => clearInterval(timer))
  return { data, error, refresh }
}

/** Off for libvirt: its configuration applies as soon as it is changed. */
export const vmIsOff = (v: Vm) => v.state === 'shut off' || v.state === 'crashed'

/** Changed while it ran: it gets these at its next start. */
export const vmPending = (v: Vm) => !vmIsOff(v) && (v.nextCpus !== v.cpus || v.nextMemoryMiB !== v.memoryMiB)

// ── The edit form ───────────────────────────────────────────────────────────

const GIB = 1024 ** 3
/** `disks`: the size of each disk HSI can grow, by its name in the VM. */
export type VmEdit = { cpus: number; memoryGiB: number; disks: Record<string, number>; iso: string }

export const vmIso = (v: Vm) => v.disks.find(d => d.target === v.cdrom)?.path ?? ''
const diskGiB = (capacity: number) => Math.round((capacity / GIB) * 100) / 100

export function editForm(v: Vm, use: VmUse | undefined): VmEdit {
  const growable = (use?.disks ?? []).filter(d => d.growable && d.capacity > 0)
  return {
    cpus: v.nextCpus, memoryGiB: v.nextMemoryMiB / 1024, iso: vmIso(v),
    disks: Object.fromEntries(growable.map(d => [d.target, diskGiB(d.capacity)])),
  }
}

export type VmEditProblem = 'cpus' | 'memory' | 'disk'

/** What is wrong in what changed: a value set by hand and left alone is fine. */
export function validateEdit(from: VmEdit, to: VmEdit, host: { cpus: number; memoryMiB: number }): VmEditProblem[] {
  const out: VmEditProblem[] = []
  if (to.cpus !== from.cpus && (!Number.isInteger(to.cpus) || to.cpus < 1 || to.cpus > host.cpus)) out.push('cpus')
  const mib = Math.round(to.memoryGiB * 1024)
  if (to.memoryGiB !== from.memoryGiB && !(mib >= 512 && mib <= host.memoryMiB)) out.push('memory')
  if (Object.entries(to.disks).some(([k, n]) => n !== from.disks[k] && !(Number.isInteger(n) && n > from.disks[k]!))) out.push('disk')
  return out
}

/** Only what changed, one disk at a time; null when nothing did. */
export function editInput(name: string, from: VmEdit, to: VmEdit) {
  const disk = Object.entries(to.disks).find(([k, n]) => n !== from.disks[k])
  const input = {
    name,
    ...(to.cpus !== from.cpus ? { cpus: to.cpus } : {}),
    ...(to.memoryGiB !== from.memoryGiB ? { memoryMiB: Math.round(to.memoryGiB * 1024) } : {}),
    ...(disk ? { disk: { target: disk[0], gib: disk[1] } } : {}),
    ...(to.iso !== from.iso ? { iso: to.iso } : {}),
  }
  return Object.keys(input).length > 1 ? input : null
}

// ── The create form ─────────────────────────────────────────────────────────

export type VmForm = {
  name: string; iso: string; cpus: number; memoryGiB: number; diskGiB: number; mountPoint: string
  desktop: boolean; network: 'local' | 'nat'; internal: boolean
}

export const defaultForm = (): VmForm => ({
  name: '', iso: '', cpus: 2, memoryGiB: 4, diskGiB: 32, mountPoint: '', desktop: false, network: 'local', internal: false,
})

export type VmFormProblem = 'name' | 'nameTaken' | 'iso' | 'cpus' | 'memory' | 'disk' | 'volume'

/** What is wrong in the form, in the order of its fields. */
export function validateCreate(f: VmForm, host: { cpus: number; memoryMiB: number }, taken: string[]): VmFormProblem[] {
  const out: VmFormProblem[] = []
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(f.name)) out.push('name')
  else if (taken.includes(f.name)) out.push('nameTaken')
  if (!f.iso.startsWith('/')) out.push('iso')
  if (!Number.isInteger(f.cpus) || f.cpus < 1 || f.cpus > host.cpus) out.push('cpus')
  const mib = Math.round(f.memoryGiB * 1024)
  if (!(mib >= 512 && mib <= host.memoryMiB)) out.push('memory')
  if (!Number.isInteger(f.diskGiB) || f.diskGiB < 1) out.push('disk')
  if (!f.mountPoint.startsWith('/')) out.push('volume')
  return out
}

export function createInput(f: VmForm) {
  return {
    name: f.name, iso: f.iso, cpus: f.cpus, memoryMiB: Math.round(f.memoryGiB * 1024), diskGiB: f.diskGiB,
    mountPoint: f.mountPoint, desktop: f.desktop, network: f.network, internal: f.internal,
  }
}

// ── The ISO picker ──────────────────────────────────────────────────────────

/** Where VM disks go on the system disk (libvirt's own folder). */
export const SYSTEM_IMAGES = '/var/lib/libvirt/images'

type Entry = { name: string; path: string; type: 'dir' | 'file'; size: number | null; mtime: string }

/** A folder's folders and .iso files, folders first, hidden ones left out. */
export function isoEntries<T extends Entry>(entries: T[]): T[] {
  const by = (a: T, b: T) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  const visible = entries.filter(e => !e.name.startsWith('.'))
  return [
    ...visible.filter(e => e.type === 'dir').sort(by),
    ...visible.filter(e => e.type === 'file' && e.name.toLowerCase().endsWith('.iso')).sort(by),
  ]
}

export function parentDir(path: string): string {
  const i = path.replace(/\/+$/, '').lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

/** The folder the picker opens on: the chosen ISO's, the first one found's, or /. */
export function isoStartDir(chosen: string, found: string[]): string {
  const p = chosen || found[0] || ''
  return p ? parentDir(p) : '/'
}

// ── What the server supports ────────────────────────────────────────────────

export type VmCaps = Awaited<ReturnType<typeof trpc.vm.caps.query>>
export type SupportKey = 'kvm' | 'uefi' | 'secureBoot' | 'tpm' | 'bridge' | 'container'
/** hint: what to do about a missing piece (a key of vmSupport.hint), '' when nothing. */
export type SupportLine = { key: SupportKey; ok: boolean; hint: string }

/** One line per piece a VM can need, the missing ones first. */
export function supportLines(c: VmCaps): SupportLine[] {
  const bridgeHint = c.network.bridge ? '' : c.network.canBridge ? 'create' : c.network.why || 'unmanaged'
  const lines: SupportLine[] = [
    { key: 'kvm', ok: c.caps.kvm, hint: c.caps.kvm ? '' : 'libvirt' },
    { key: 'uefi', ok: c.caps.uefi, hint: c.caps.uefi ? '' : 'ovmf' },
    // Secure Boot comes with UEFI: its own line only when UEFI is there.
    ...(c.caps.uefi ? [{ key: 'secureBoot' as const, ok: c.caps.secureBoot, hint: c.caps.secureBoot ? '' : 'ovmf' }] : []),
    { key: 'tpm', ok: c.caps.tpm, hint: c.caps.tpm ? '' : 'swtpm' },
    { key: 'bridge', ok: !!c.network.bridge, hint: bridgeHint },
    ...(c.container ? [{ key: 'container' as const, ok: true, hint: '' }] : []),
  ]
  return [...lines.filter(l => !l.ok), ...lines.filter(l => l.ok)]
}

/** The support lines by section, for the compatibility dialog; `missing`
 *  counts what a VM could need and the server lacks. */
export function supportSections(c: VmCaps) {
  const lines = supportLines(c)
  return {
    virtualization: lines.filter(l => l.key === 'kvm' || l.key === 'uefi' || l.key === 'secureBoot' || l.key === 'tpm'),
    network: lines.filter(l => l.key === 'bridge'),
    container: c.container,
    missing: lines.filter(l => !l.ok).length,
  }
}

/** Opens the compatibility dialog (header button); the panel sets the count. */
export const vmSupportOpen = ref(false)
export const vmSupportMissing = ref(0)
/** A bridge change waiting for its confirmation (shown on the page until kept or undone). */
export const bridgePending = ref<{ checkpoint: string; expiresAt: number } | null>(null)
