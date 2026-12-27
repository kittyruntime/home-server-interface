import type { FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import net from 'node:net'
import { requestSync } from '../worker'
import { takeTicket } from '../services/vm-console'
import { log } from '../utils/log'

// The screen of a VM in the browser (noVNC): a WebSocket relayed to the VM's
// VNC port, which listens on 127.0.0.1 only. The ticket (vm.consoleTicket)
// names the VM and stands for the admin's session.
export async function vmConsoleRoutes(app: FastifyInstance) {
  await app.register(websocket, { options: { maxPayload: 16 * 1024 * 1024 } })
  app.get('/vm-console', { websocket: true }, (socket, req) => {
    const ticket = String((req.query as Record<string, unknown>).ticket ?? '')
    const t = takeTicket(ticket)
    if (!t) { socket.close(4401, 'Invalid or expired ticket'); return }
    requestSync<{ port: number }>('root.vm.vnc', { name: t.name }, 10_000).then(({ port }) => {
      const tcp = net.connect(port, '127.0.0.1')
      const end = () => { tcp.destroy(); if (socket.readyState === socket.OPEN) socket.close() }
      tcp.on('data', d => { if (socket.readyState === socket.OPEN) socket.send(d) })
      tcp.on('close', end)
      tcp.on('error', err => { log.warn({ err, vm: t.name }, 'vm-console: VNC connection failed'); end() })
      socket.on('message', (d: Buffer) => tcp.write(d))
      socket.on('close', () => tcp.destroy())
    }).catch(err => {
      socket.close(4404, err instanceof Error ? err.message.slice(0, 120) : 'No screen')
    })
  })
}
