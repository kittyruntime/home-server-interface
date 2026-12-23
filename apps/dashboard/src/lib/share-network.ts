// Which of the server's addresses to give someone: it has one on each network
// it is plugged into, and NFS may be open to some of them only.

export interface ServerAddress { address: string; network: string; device: string; viewer: boolean }

const toInt = (ip: string) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0) >>> 0
function range(entry: string): { net: number; bits: number } | null {
  const [ip, prefix = '32'] = entry.split('/')
  return /^\d+(\.\d+){3}$/.test(ip ?? '') ? { net: toInt(ip!), bits: Number(prefix) } : null
}

/** Whether some machine is in both: one IPv4 address or network holds the other. */
export function overlaps(a: string, b: string): boolean {
  const x = range(a), y = range(b)
  if (!x || !y) return false
  const bits = Math.min(x.bits, y.bits)
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return ((x.net & mask) >>> 0) === ((y.net & mask) >>> 0)
}

/** What a network is called in a choice: itself, or the address when two cards share it. */
export function networkLabel(a: ServerAddress, all: ServerAddress[]): string {
  return all.filter(o => o.network === a.network).length > 1 ? a.address : a.network
}

/**
 * The address to mount an NFS export at: the chosen one when its network is
 * allowed, else one that is. `open` is false when no network of the server is:
 * no machine beside it can mount the share.
 */
export function nfsAddress(all: ServerAddress[], chosen: ServerAddress | undefined, clients: string[]): { address: ServerAddress | undefined; open: boolean } {
  const allowed = (a: ServerAddress) => clients.some(c => overlaps(c, a.network))
  if (!chosen || allowed(chosen)) return { address: chosen, open: true }
  const other = all.find(allowed)
  // An IPv6 client says nothing of the IPv4 networks.
  return { address: other ?? chosen, open: !!other || clients.some(c => c.includes(':')) }
}
