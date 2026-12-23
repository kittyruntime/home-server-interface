// Lists of network interfaces that stay readable with two of them or thirty.

/** Up to this many choices sit side by side; more go in a list. */
export const SIDE_BY_SIDE = 3
/** Rows shown before "show the others". */
export const FIRST_ROWS = 6

const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })

interface Iface { device: string; connection?: string; state: string; addresses: string[]; gateway?: string }

export const interfaceUp = (i: Pick<Iface, 'state' | 'addresses'>) => i.addresses.length > 0 || i.state.startsWith('connected')

/** The one with the way out first, then by name. */
export function sortInterfaces<T extends Iface>(list: T[]): T[] {
  return [...list].sort((a, b) => Number(!!b.gateway) - Number(!!a.gateway) || byName(a.device, b.device))
}

/** Those that carry something, and the others: unplugged ports, spare cards. */
export function splitInterfaces<T extends Iface>(list: T[]): { used: T[]; idle: T[] } {
  const sorted = sortInterfaces(list)
  return { used: sorted.filter(interfaceUp), idle: sorted.filter(i => !interfaceUp(i)) }
}

export function matchInterface(i: Pick<Iface, 'device' | 'connection' | 'addresses'>, query: string): boolean {
  const q = query.trim().toLowerCase()
  return !q || [i.device, i.connection ?? '', ...i.addresses].some(v => v.toLowerCase().includes(q))
}

/** Network ports for the live view: those in use first, never moving with the traffic. */
export function sortPorts<T extends { name: string; up: boolean; addrs: unknown[] }>(ports: T[]): T[] {
  const rank = (p: T) => (p.up && p.addrs.length ? 0 : p.up ? 1 : 2)
  return [...ports].sort((a, b) => rank(a) - rank(b) || byName(a.name, b.name))
}
