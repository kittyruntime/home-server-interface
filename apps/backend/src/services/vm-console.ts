import { randomBytes } from 'node:crypto'

// The VM screen (VNC on 127.0.0.1) reaches the browser through a WebSocket
// relay. A browser WebSocket carries no Authorization header, so an admin
// first asks a ticket (tRPC, authenticated): random, for one VM, used once,
// valid 30 seconds.

const TTL_MS = 30_000
const tickets = new Map<string, { name: string; userId: string; expires: number }>()

export function issueTicket(name: string, userId: string, now = Date.now()): string {
  for (const [t, v] of tickets) if (v.expires <= now) tickets.delete(t)
  const ticket = randomBytes(32).toString('hex')
  tickets.set(ticket, { name, userId, expires: now + TTL_MS })
  return ticket
}

export function takeTicket(ticket: string, now = Date.now()): { name: string; userId: string } | null {
  const t = tickets.get(ticket)
  if (!t) return null
  tickets.delete(ticket)
  return t.expires > now ? { name: t.name, userId: t.userId } : null
}
