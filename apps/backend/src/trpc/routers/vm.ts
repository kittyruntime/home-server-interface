import { z } from 'zod'
import { router, adminProcedure } from '../index'
import { requestSync } from '../../worker'
import { issueTicket } from '../../services/vm-console'

// Virtual machines (root worker, vm.go): read here, changed through the vm.*
// plans (storage.plan / storage.execute). Admins only.

export type VmNIC = { kind: string; source: string; model: string; mac: string }
export type VmDisk = { device: string; path: string; target: string }
export type Vm = {
  name: string; state: string; cpus: number; memoryMiB: number; autostart: boolean
  nics: VmNIC[]; disks: VmDisk[]; vnc: boolean; desktop: boolean; addresses: string[]; internal: boolean
  /** What it gets from its next start, when changed while running. */
  nextCpus: number; nextMemoryMiB: number
  /** The CD drive HSI changes the disc of, "" without one. */
  cdrom: string
}
export type VmUse = {
  name: string
  /** Of the VM's own CPUs, 0 to 100; null while it is off. */
  cpuPct: number | null
  /** Bytes: what its system uses ("guest"), or what the VM holds on the server ("host"). */
  memory: number | null; memoryFrom: '' | 'guest' | 'host'
  disks: Array<{ target: string; capacity: number; used: number; growable: boolean }>
}
export type VmList = {
  availability: { available: boolean; missing: '' | 'virsh' | 'libvirtd' | 'kvm' }
  vms: Vm[]
  host: { cpus: number; memoryMiB: number }
  /** The server's network: a bridge holding it, or whether HSI can make one. */
  network: { bridge: string; iface: string; canBridge: boolean; why: '' | 'unmanaged' | 'container' | 'noroute' }
}

export type VmCaps = {
  availability: VmList['availability']
  caps: { kvm: boolean; uefi: boolean; secureBoot: boolean; tpm: boolean; buses: string[] }
  network: VmList['network']
  container: string
  virtio: boolean
}

export const vmRouter = router({
  // What the server can run (from libvirt), for the VMs page and the form.
  caps: adminProcedure.query(() => requestSync<VmCaps>('root.vm.caps', {}, 30_000)),

  list: adminProcedure.query(() => requestSync<VmList>('root.vm.list', {}, 30_000)),

  // What each VM uses now: CPU, memory, and its disks' room on the server.
  stats: adminProcedure.query(() => requestSync<{ vms: VmUse[] }>('root.vm.stats', {}, 30_000)),

  // The ISO images on the data volumes, for the create form.
  isos: adminProcedure.query(() => requestSync<{ isos: string[]; virtio: boolean; system: { path: string; free: number } }>('root.vm.isos', {}, 30_000)),

  // The screen opens a WebSocket, which carries no Authorization header: a
  // ticket for that VM, used once within 30 seconds, stands for the session.
  consoleTicket: adminProcedure
    .input(z.object({ name: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/) }))
    .mutation(({ ctx, input }) => ({ ticket: issueTicket(input.name, ctx.user.userId) })),
})
