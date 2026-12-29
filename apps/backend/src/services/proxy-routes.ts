import { createHash } from 'node:crypto'
import { parseComposeYaml } from '@app/compose'
import { requestSync } from '../worker'
import { scanStacks } from './containerStacks'
import { log } from '../utils/log'

// Built-in reverse proxy: every TCP port of an app with a domain becomes a
// route. The root worker validates the list, keeps it and applies it to Caddy;
// the backend sends it after each app change and at start.

export interface ProxyRoute { domain: string; port: number; host?: string; tls: boolean; localCa: boolean; app: string }
export interface ProxyStatus {
  available: boolean
  enabled: boolean
  active: boolean
  dashboardDomain: string
  acmeEmail: string
  routes: ProxyRoute[]
  lastError: string
}
type SyncReply = { applied: boolean; error?: string }

export function routesFromStacks(stacks: Array<{ name: string; content: string }>): ProxyRoute[] {
  const routes: ProxyRoute[] = []
  for (const s of stacks) {
    let app
    try { app = parseComposeYaml(s.content, s.name).app } catch { continue }
    for (const p of app?.ports ?? []) {
      if (p.protocol !== 'tcp' || !p.domain) continue
      routes.push({ domain: p.domain, port: p.hostPort, ...(p.hostIp ? { host: p.hostIp } : {}), tls: !!p.tls, localCa: !!p.localCa, app: s.name })
    }
  }
  return routes.sort((a, b) => a.domain.localeCompare(b.domain) || a.app.localeCompare(b.app))
}

let deps = {
  scan: () => scanStacks() as Promise<Array<{ name: string; content: string }>>,
  send: (routes: ProxyRoute[]) => requestSync<SyncReply>('root.proxy.routes', { routes }, 15_000),
  delayMs: 1_000,
}

/** Tests replace the stack scan, the worker request and the delay. */
export function setProxySyncDeps(d: typeof deps): void {
  deps = d
  lastApplied = null
}

let timer: NodeJS.Timeout | null = null
let lastApplied: string | null = null

async function syncNow(): Promise<void> {
  const routes = routesFromStacks(await deps.scan())
  const hash = createHash('sha256').update(JSON.stringify(routes)).digest('hex')
  if (hash === lastApplied) return
  const reply = await deps.send(routes)
  // A refused list is sent again on the next change; the worker keeps the
  // error for the dashboard.
  lastApplied = reply.applied ? hash : null
}

/** Sends the routes to the worker once the app changes of the next second are in. */
export function scheduleProxySync(): void {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    syncNow().catch(err => log.warn({ err }, 'proxy: route sync failed'))
  }, deps.delayMs)
  timer.unref?.()
}
