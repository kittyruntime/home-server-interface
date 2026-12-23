import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

// The addresses computers reach the NAS at. HSI is often opened through a
// domain name or a proxy that SMB and NFS clients cannot use, and a server
// with several network cards has one address on each network.

/** Interfaces of containers and VMs: nobody connects through them. */
const VIRTUAL = /^(lo|docker|br-|veth|virbr|vnet|lxc|lxd|cni|flannel|cali|podman)/
/** VPNs: an address worth showing only to someone who comes through it. */
const VPN = /^(tun|tap|wg|tailscale|zt)/

type Interfaces = ReturnType<typeof networkInterfaces>
export interface ServerAddress {
  address: string
  /** Its network, as NFS and firewalls write it: 192.168.1.0/24. */
  network: string
  device: string
  /** The person asking is on that network. */
  viewer: boolean
}

function isPrivateV4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

const toInt = (ip: string) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0) >>> 0
const toIp = (n: number) => [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.')

/** The interface of the default route in /proc/net/route, the lowest metric first. */
export function defaultDevice(route = readRoute()): string {
  return route.split('\n').slice(1).map(l => l.trim().split(/\s+/))
    .filter(f => f.length > 7 && f[1] === '00000000' && f[7] === '00000000')
    .sort((a, b) => Number(a[6]) - Number(b[6]))[0]?.[0] ?? ''
}
function readRoute(): string {
  try { return readFileSync('/proc/net/route', 'utf8') } catch { return '' }
}

/**
 * The server's private IPv4 addresses, one a network card: first the one on
 * the viewer's own network, then the one of the default route.
 */
export function serverAddresses(viewerIp?: string, ifaces: Interfaces = networkInterfaces(), main = defaultDevice()): ServerAddress[] {
  const ip = viewerIp?.replace(/^::ffff:/, '')
  const viewer = ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? toInt(ip) : null
  const rank = (a: ServerAddress) => (a.viewer ? 0 : a.device === main ? 1 : 2)
  return Object.entries(ifaces)
    .filter(([device]) => !VIRTUAL.test(device))
    .flatMap(([device, addrs]) => (addrs ?? []).filter(a => a.family === 'IPv4' && !a.internal).map(a => {
      const mask = toInt(a.netmask), net = (toInt(a.address) & mask) >>> 0
      const bits = mask.toString(2).split('1').length - 1
      return { address: a.address, network: `${toIp(net)}/${bits}`, device, viewer: viewer !== null && ((viewer & mask) >>> 0) === net }
    }))
    .filter(a => (VPN.test(a.device) ? a.viewer : isPrivateV4(a.address)))
    .sort((a, b) => rank(a) - rank(b) || a.device.localeCompare(b.device, 'en', { numeric: true }))
}

/** Where this viewer reaches the server: the first of its addresses, or "". */
export function lanAddress(ifaces?: Interfaces, viewerIp?: string): string {
  return serverAddresses(viewerIp, ifaces)[0]?.address ?? ''
}

/** The viewer's address as the server sees it. */
export function callerIp(req: { ip?: string; headers: Record<string, string | string[] | undefined> }): string | undefined {
  return req.ip ?? req.headers['x-forwarded-for']?.toString()
}
