import { ref } from 'vue'
import { trpc } from './trpc'

// Containers that run on the server without HSI: started by hand or by a
// Compose file of their own. Counted in the header of Apps, listed in a dialog.

export type UnmanagedContainer = Awaited<ReturnType<typeof trpc.container.app.listUnmanaged.query>>[number]

export const unmanaged = ref<UnmanagedContainer[]>([])
export const unmanagedError = ref<string | null>(null)

export async function loadUnmanaged() {
  try {
    unmanaged.value = await trpc.container.app.listUnmanaged.query()
    unmanagedError.value = null
  } catch (e) {
    unmanagedError.value = (e as Error)?.message || 'error'
  }
}

/** The names an app of HSI can have; Docker allows more. */
export const canImport = (name: string) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)

/** By Compose project, those that have none first. */
export function byProject<T extends { name: string; composeProject: string | null }>(list: readonly T[]): { project: string | null; containers: T[] }[] {
  const groups = new Map<string | null, T[]>()
  for (const c of [...list].sort((a, b) => a.name.localeCompare(b.name))) groups.set(c.composeProject, [...groups.get(c.composeProject) ?? [], c])
  return [...groups].map(([project, containers]) => ({ project, containers }))
    .sort((a, b) => a.project === null ? -1 : b.project === null ? 1 : a.project.localeCompare(b.project))
}

/** The published ports, without repeating those Docker lists for IPv4 and IPv6. */
export function publishedPorts(ports: readonly { hostPort: number }[], max = 3): string {
  const all = [...new Set(ports.map(p => p.hostPort).filter(Boolean))].sort((a, b) => a - b)
  return all.slice(0, max).join(', ') + (all.length > max ? ` +${all.length - max}` : '')
}
