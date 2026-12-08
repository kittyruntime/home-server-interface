// Built-in reverse proxy: the same rule as the root worker (isLocalName in
// proxy_config.go). Names only reached on the LAN get their certificate from
// the local authority; Let's Encrypt cannot validate them.

const LOCAL_SUFFIXES = ['.lan', '.local', '.home.arpa', '.internal']

function isIp(h: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || (h.includes(':') && /^[0-9a-f:.]+$/.test(h))
}

export function isLocalName(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (isIp(h) || !h.includes('.')) return true
  return LOCAL_SUFFIXES.some(s => h.endsWith(s))
}
