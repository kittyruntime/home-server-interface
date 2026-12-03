import { onBeforeUnmount, onMounted, ref } from 'vue'
import { trpc } from './trpc'

// Virtual machines (root worker, vm.go): read from libvirt, changed through
// the vm.* plans. Simple actions run in one click, like a USB mount.

export type VmList = Awaited<ReturnType<typeof trpc.vm.list.query>>
export type Vm = VmList['vms'][number]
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
