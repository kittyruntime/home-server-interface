import assert from 'node:assert/strict'
import './setup'

async function testProxyRoutes() {
  const pr = await import('../services/proxy-routes')
  const jellyfin = [
    'services:',
    '  jellyfin:',
    '    image: jellyfin/jellyfin:latest',
    '    container_name: jellyfin',
    '    ports:',
    '      - "8096:8096"',
    '      - "8920:8920"',
    '      - "7359:7359/udp"',
    '    x-hsi:',
    '      ports:',
    '        - { containerPort: 8096, domain: jellyfin.lan, tls: true, publicPort: null }',
    '        - { containerPort: 7359, domain: udp.lan, tls: false, publicPort: null }',
    '',
  ].join('\n')
  const plain = 'services:\n  notes:\n    image: example/notes:1\n    container_name: notes\n    ports:\n      - "8080:80"\n'
  assert.deepEqual(pr.routesFromStacks([{ name: 'jellyfin', content: jellyfin }, { name: 'notes', content: plain }]),
    [{ domain: 'jellyfin.lan', port: 8096, tls: true, localCa: false, app: 'jellyfin' }],
    'TCP ports with a domain only')
  assert.deepEqual(pr.routesFromStacks([{ name: 'notes', content: plain }]), [], 'a removed app has no route')

  const bound = jellyfin.replace('"8096:8096"', '"192.168.1.10:8096:8096"')
  assert.deepEqual(pr.routesFromStacks([{ name: 'jellyfin', content: bound }]),
    [{ domain: 'jellyfin.lan', port: 8096, host: '192.168.1.10', tls: true, localCa: false, app: 'jellyfin' }],
    'a port published on one address keeps its name')

  const sent: unknown[] = []
  let stacks = [{ name: 'jellyfin', content: jellyfin }]
  pr.setProxySyncDeps({
    scan: async () => stacks,
    send: async routes => { sent.push(routes); return { applied: true } },
    delayMs: 5,
  })
  pr.scheduleProxySync(); pr.scheduleProxySync(); pr.scheduleProxySync()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(sent.length, 1, 'calls within the delay send once')
  pr.scheduleProxySync()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(sent.length, 1, 'unchanged routes are not sent again')
  stacks = []
  pr.scheduleProxySync()
  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(sent[1], [], 'a removed app clears its route')

  // A refused sync is retried on the next change even with the same routes.
  let refuse = true
  sent.length = 0
  stacks = [{ name: 'jellyfin', content: jellyfin }]
  pr.setProxySyncDeps({
    scan: async () => stacks,
    send: async routes => { sent.push(routes); return refuse ? { applied: false, error: 'no' } : { applied: true } },
    delayMs: 5,
  })
  pr.scheduleProxySync()
  await new Promise(r => setTimeout(r, 30))
  refuse = false
  pr.scheduleProxySync()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(sent.length, 2, 'refused routes are sent again')
}
await testProxyRoutes()
