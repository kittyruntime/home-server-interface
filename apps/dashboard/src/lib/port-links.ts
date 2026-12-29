// Published ports as links to the app: http on the server's LAN address, or
// the address recorded for the port behind the admin's own reverse proxy.

export interface LinkablePort {
  hostPort: number
  hostIp?: string
  protocol?: string
  domain?: string
  tls?: boolean
  publicPort?: number
}

/** The URL a published port is opened at, or null for a UDP port. */
export function portUrl(port: LinkablePort, host: string): string | null {
  if (port.protocol === 'udp') return null
  if (port.domain) {
    const scheme = port.tls ? 'https' : 'http'
    return `${scheme}://${port.domain}${port.publicPort ? `:${port.publicPort}` : ''}/`
  }
  // Published on one address: only that one answers, and a loopback one only
  // on the server itself.
  const own = port.hostIp && !['0.0.0.0', '::'].includes(port.hostIp) ? port.hostIp : null
  if (own && (own.startsWith('127.') || own === '::1')) return null
  const target = own ?? host
  if (!target) return null
  const h = target.includes(':') && !target.startsWith('[') ? `[${target}]` : target
  return `http://${h}:${port.hostPort}/`
}
