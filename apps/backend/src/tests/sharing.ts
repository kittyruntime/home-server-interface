import assert from 'node:assert/strict'
import './setup'

// Sharing app: what a signed-in user may see of SMB.
function fakeSharingDb() {
  const users = [
    { id: 'u-alice', username: 'alice', isAdmin: false },
    { id: 'u-bob', username: 'bob', isAdmin: false },
    { id: 'u-root', username: 'admin', isAdmin: true },
  ]
  const shares = [
    { id: 's-films', placeId: 'p-films', smbName: null, enabled: true, readOnly: false, guestOk: false, hidden: false, createdAt: new Date(1), place: { name: 'Films', path: '/srv/films' } },
    { id: 's-docs', placeId: 'p-docs', smbName: null, enabled: true, readOnly: false, guestOk: false, hidden: false, createdAt: new Date(2), place: { name: 'Docs', path: '/srv/docs' } },
    { id: 's-public', placeId: 'p-public', smbName: null, enabled: true, readOnly: true, guestOk: true, hidden: false, createdAt: new Date(3), place: { name: 'Public', path: '/srv/public' } },
  ]
  const userPerms: Record<string, any[]> = { 'p-films': [{ canWrite: true, user: { username: 'alice' } }] }
  const groupPerms: Record<string, any[]> = { 'p-docs': [{ canWrite: false, group: { members: [{ user: { username: 'bob' } }] } }] }
  const events = [
    { id: 'e1', at: new Date(3), kind: 'auth', result: 'refused', reason: 'wrong_password', user: 'alice', ip: '10.0.0.1', machine: 'A', share: '' },
    { id: 'e2', at: new Date(2), kind: 'connect', result: 'ok', reason: '', user: 'bob', ip: '10.0.0.2', machine: 'B', share: 'Docs' },
  ]
  let lastWhere: any = null
  const prisma: any = {
    user: {
      findUnique: async ({ where }: any) => {
        const u = users.find(x => x.id === where.id)
        return u ? { ...u, isUserManager: u.isAdmin, mustChangePassword: false, capabilities: [] } : null
      },
      findMany: async ({ where }: any) => users.filter(u => (!where?.isAdmin || u.isAdmin) &&
        (where?.sambaEnabled === undefined || ((u as any).sambaEnabled ?? true) === where.sambaEnabled)),
    },
    share: { findMany: async () => shares },
    userPlacePermission: { findMany: async ({ where }: any) => userPerms[where.placeId] ?? [] },
    groupPlacePermission: { findMany: async ({ where }: any) => groupPerms[where.placeId] ?? [] },
    shareEvent: {
      findMany: async ({ where }: any) => {
        lastWhere = where
        return events.filter(e => (!where?.user || e.user === where.user) && (!where?.share || e.share === where.share))
      },
    },
  }
  return { prisma, lastWhere: () => lastWhere }
}

async function testDefsCarryTimeMachine() {
  const { desiredShareDefs } = await import('../services/sharing.service')
  const { prisma } = fakeSharingDb()
  prisma.volumeHold = { findMany: async () => [] }
  const defs: any[] = await desiredShareDefs(prisma, { kind: 'update', id: 's-films', patch: { timeMachine: true, timeMachineMaxGb: 500 } })
  const films = defs.find(d => d.name === 'Films')
  assert.equal(films.timeMachine, true)
  assert.equal(films.timeMachineMaxGb, 500)
  const docs = defs.find(d => d.name === 'Docs')
  assert.equal(docs.timeMachine, false, 'a row from before the column reads as off')
  assert.equal(docs.timeMachineMaxGb, 0, 'no cap')
}
await testDefsCarryTimeMachine()

async function testTimeMachineNeedsTheMacModules() {
  const sp = await import('../services/sharing-plan')
  assert.match(sp.timeMachineRefusal(null) ?? '', /Samba/)
  assert.match(sp.timeMachineRefusal({ installed: true, timeMachine: false } as any) ?? '', /fruit/)
  assert.equal(sp.timeMachineRefusal({ installed: true, timeMachine: true } as any), null)
}
await testTimeMachineNeedsTheMacModules()

async function testNfsClientsAreAddressesOrNetworks() {
  const nfs = await import('../services/nfs')
  assert.deepEqual(nfs.parseNfsClients('192.168.1.0/24, 10.0.0.5  fd00::/64'), { clients: ['192.168.1.0/24', '10.0.0.5', 'fd00::/64'] })
  for (const bad of ['', '*', '0.0.0.0/0', '::/0', 'pc.lan', '10.0.0.1(rw)', '10.0.0.0/33', Array(17).fill('10.0.0.1').join(' ')])
    assert.ok('error' in nfs.parseNfsClients(bad), `accepted ${JSON.stringify(bad)}`)
  assert.equal(nfs.clientAllowed('192.168.1.47', ['192.168.1.0/24']), true)
  assert.equal(nfs.clientAllowed('192.168.2.1', ['192.168.1.0/24', '10.0.0.5']), false)
  assert.equal(nfs.clientAllowed('10.0.0.5', ['10.0.0.5']), true)
  assert.equal(nfs.suggestNfsClients('192.168.1.47'), '192.168.1.0/24')
  assert.equal(nfs.suggestNfsClients('::ffff:10.1.2.3'), '10.1.2.0/24')
  assert.equal(nfs.suggestNfsClients('8.8.8.8'), '')
  assert.equal(nfs.suggestNfsClients(undefined), '')
}
await testNfsClientsAreAddressesOrNetworks()

async function testNfsExportsFollowWritePermission() {
  const { desiredShareDefs, desiredNfsExports } = await import('../services/sharing.service')
  const { prisma } = fakeSharingDb()
  prisma.volumeHold = { findMany: async () => [] }
  const base = { nfs: true, nfsClients: '192.168.1.0/24' }
  const change: any = { kind: 'update', id: 's-films', patch: { ...base, nfsWriteAs: 'alice', smb: false } }
  const exports: any[] = await desiredNfsExports(prisma, change)
  assert.deepEqual(exports, [{ path: '/srv/films', clients: ['192.168.1.0/24'], writeAs: 'alice', fsid: 's-films', unavailable: false }])
  assert.ok(!(await desiredShareDefs(prisma, change)).some((d: any) => d.name === 'Films'), 'an NFS-only share is not in smb.conf')
  const bob: any[] = await desiredNfsExports(prisma, { kind: 'update', id: 's-docs', patch: { ...base, nfsWriteAs: 'bob' } } as any)
  assert.equal(bob[0].writeAs, '', 'bob only reads Docs: the export is read-only')
  const ro: any[] = await desiredNfsExports(prisma, { kind: 'update', id: 's-films', patch: { ...base, nfsWriteAs: 'alice', readOnly: true } } as any)
  assert.equal(ro[0].writeAs, '', 'a read-only share exports read-only')
  const admin: any[] = await desiredNfsExports(prisma, { kind: 'update', id: 's-docs', patch: { ...base, nfsWriteAs: 'admin' } } as any)
  assert.equal(admin[0].writeAs, 'admin', 'an admin writes everywhere')
}
await testNfsExportsFollowWritePermission()

async function testLanAddressIsTheServersOwn() {
  const { lanAddress } = await import('../services/lan-address')
  const v4 = (address: string, internal = false) => ({ address, family: 'IPv4', internal, netmask: '255.255.255.0', mac: '', cidr: null }) as any
  assert.equal(lanAddress({
    'lo': [v4('127.0.0.1', true)], 'docker0': [v4('172.17.0.1')], 'br-1a2b': [v4('172.18.0.1')], 'veth9': [v4('10.0.5.1')],
    'tailscale0': [v4('100.64.0.3')], 'enp3s0': [{ address: 'fe80::1', family: 'IPv6', internal: false } as any, v4('192.168.1.222')],
  }), '192.168.1.222')
  assert.equal(lanAddress({ wlan0: [v4('10.0.0.7')], virbr0: [v4('192.168.122.1')] }), '10.0.0.7', 'a VM bridge is not the LAN')
  assert.equal(lanAddress({ lo: [v4('127.0.0.1', true)], eth0: [v4('203.0.113.5')] }), '', 'a public address is not a LAN address')
  const two = { ens18: [v4('192.168.1.48')], ens19: [v4('10.42.0.4')] }
  assert.equal(lanAddress(two, '10.42.0.77'), '10.42.0.4', "the address on the viewer's own network")
  assert.equal(lanAddress(two, '::ffff:192.168.1.5'), '192.168.1.48')
  assert.equal(lanAddress(two, '203.0.113.9'), '192.168.1.48', 'from outside: the first one')

  // Several network cards: every address, with its network.
  const { serverAddresses, defaultDevice } = await import('../services/lan-address')
  const wide = { ...v4('10.8.3.9'), netmask: '255.255.252.0' }
  const many = { docker0: [v4('172.17.0.1')], enp10s0: [wide], enp2s0: [v4('192.168.1.48')], wg0: [v4('10.42.0.2')] }
  const seen = (viewer?: string, main = '') => serverAddresses(viewer, many, main).map(a => `${a.address} ${a.network} ${a.device}${a.viewer ? ' viewer' : ''}`)
  assert.deepEqual(seen(), ['192.168.1.48 192.168.1.0/24 enp2s0', '10.8.3.9 10.8.0.0/22 enp10s0'], 'no VPN for someone who is not on it')
  assert.deepEqual(seen('203.0.113.9', 'enp10s0'), ['10.8.3.9 10.8.0.0/22 enp10s0', '192.168.1.48 192.168.1.0/24 enp2s0'], 'the default route first')
  assert.deepEqual(seen('10.42.0.7', 'enp10s0'), ['10.42.0.2 10.42.0.0/24 wg0 viewer', '10.8.3.9 10.8.0.0/22 enp10s0', '192.168.1.48 192.168.1.0/24 enp2s0'])
  const route = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nwlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\neth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\neth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\n'
  assert.deepEqual([defaultDevice(route), defaultDevice('')], ['eth0', ''])
}
await testLanAddressIsTheServersOwn()

async function testSftpViewsFollowAccess() {
  const { desiredSftpUsers } = await import('../services/sharing.service')
  const { prisma } = fakeSharingDb()
  prisma.volumeHold = { findMany: async () => [{ mountPoint: '/srv/docs', reason: 'missing' }] }
  const both: any = { kind: 'update', id: 's-films', patch: { sftp: true } }
  const users: any[] = await desiredSftpUsers(prisma, both)
  assert.deepEqual(users, [
    { user: 'admin', shares: [{ name: 'Films', path: '/srv/films', write: true, unavailable: false }] },
    { user: 'alice', shares: [{ name: 'Films', path: '/srv/films', write: true, unavailable: false }] },
  ])
  const ro: any[] = await desiredSftpUsers(prisma, { kind: 'update', id: 's-films', patch: { sftp: true, readOnly: true } } as any)
  assert.ok(ro.every(u => u.shares.every((s: any) => !s.write)), 'a read-only share is read-only for everyone')
  const docs: any[] = await desiredSftpUsers(prisma, { kind: 'update', id: 's-docs', patch: { sftp: true } } as any)
  assert.deepEqual(docs.find(u => u.user === 'bob').shares, [{ name: 'Docs', path: '/srv/docs', write: false, unavailable: true }])
  const gone: any[] = await desiredSftpUsers(prisma, both, { withoutUser: 'alice' })
  assert.deepEqual(gone.map(u => u.user), ['admin'])
  const off: any[] = await desiredSftpUsers(prisma)
  assert.deepEqual(off, [], 'no share over SFTP, nobody')
  // Turning the network account off turns SFTP off too.
  const optedOut = fakeSharingDb().prisma
  optedOut.volumeHold = { findMany: async () => [] }
  const realFind = optedOut.user.findMany
  optedOut.user.findMany = async (q: any) => q?.where?.sambaEnabled === false ? [{ username: 'alice' }] : realFind(q)
  assert.deepEqual((await desiredSftpUsers(optedOut, both) as any[]).map(u => u.user), ['admin'], 'alice opted out of network access')
}
await testSftpViewsFollowAccess()

async function testSharePlanCarriesSftp() {
  const sp = await import('../services/sharing-plan')
  let sent: any = null
  const deps: any = {
    smbdInstalled: async () => false, defs: async () => [], nfs: async () => [], sftp: async () => [{ user: 'alice', shares: [] }],
    worker: async (_s: string, p: any) => { sent = p; return { steps: [], fingerprint: 'f' } },
  }
  await sp.previewShareChange('share.update', 'x', deps)
  assert.deepEqual(sent.input.sftp, { users: [{ user: 'alice', shares: [] }] })
  await assert.rejects(sp.previewShareChange('share.update', 'x', { ...deps, worker: async () => { throw Object.assign(new Error('x'), { code: 'SFTP_UNSUPPORTED' }) } }),
    (e: any) => e.code === 'PRECONDITION_FAILED' && /sshd_config\.d/.test(e.message))
}
await testSharePlanCarriesSftp()

async function testNfsOnlySharesDoNotNeedSamba() {
  const sp = await import('../services/sharing-plan')
  let sent: any = null
  const deps: any = {
    smbdInstalled: async () => false, defs: async () => [], nfs: async () => [{ path: '/srv/x' }],
    worker: async (_s: string, p: any) => { sent = p; return { steps: [], fingerprint: 'f' } },
  }
  await sp.previewShareChange('share.update', 'x', deps)
  assert.deepEqual(sent.input.nfs, { exports: [{ path: '/srv/x' }] })
  await assert.rejects(sp.previewShareChange('share.update', 'x', { ...deps, defs: async () => [{ name: 'x' }] }),
    (e: any) => e.code === 'PRECONDITION_FAILED')
  await assert.rejects(sp.previewShareChange('share.update', 'x', { ...deps, worker: async () => { throw Object.assign(new Error('no'), { code: 'NFS_MISSING' }) } }),
    (e: any) => e.code === 'PRECONDITION_FAILED' && /NFS/.test(e.message))
}
await testNfsOnlySharesDoNotNeedSamba()

async function testSharingNonAdminSeesOnlyOwnData() {
  const view = await import('../services/sharing-view.service')
  const { prisma, lastWhere } = fakeSharingDb()
  const bob = await view.viewerOf(prisma, 'u-bob')
  const conns = [{ user: 'alice', share: 'Films' }, { user: 'bob', share: 'Docs' }]
  assert.deepEqual(view.visibleSessions(conns, bob), [{ user: 'bob', share: 'Docs' }])
  const page = await view.listEvents(prisma, bob, { user: 'alice', limit: 50 })
  assert.equal(lastWhere().user, 'bob', "a non-admin's filter is forced to their own name")
  assert.deepEqual(page.items.map((e: any) => e.id), ['e2'])
  const mine = await view.reachableShares(prisma, bob)
  assert.ok(!mine.some(s => s.name === 'Films'), 'bob cannot reach Films')
  const admin = await view.viewerOf(prisma, 'u-root')
  assert.equal(view.visibleSessions(conns, admin).length, 2)
  await view.listEvents(prisma, admin, { user: 'alice', limit: 50 })
  assert.equal(lastWhere().user, 'alice', 'an admin filters freely')
}
await testSharingNonAdminSeesOnlyOwnData()

async function testMineIncludesGroupAndGuestShares() {
  const view = await import('../services/sharing-view.service')
  const { prisma } = fakeSharingDb()
  const bob = await view.reachableShares(prisma, await view.viewerOf(prisma, 'u-bob'))
  assert.deepEqual(bob.map(s => [s.name, s.level, s.guestOk]), [['Docs', 'read', false], ['Public', 'read', true]])
  const alice = await view.reachableShares(prisma, await view.viewerOf(prisma, 'u-alice'))
  assert.deepEqual(alice.map(s => [s.name, s.level]), [['Films', 'write'], ['Public', 'read']])
  const admin = await view.reachableShares(prisma, await view.viewerOf(prisma, 'u-root'))
  assert.deepEqual(admin.map(s => [s.name, s.level]), [['Films', 'write'], ['Docs', 'write'], ['Public', 'read']])
}
await testMineIncludesGroupAndGuestShares()

async function testSharingAdminOnlyEndpoints() {
  const { sharingRouter } = await import('../trpc/routers/sharing')
  const { prisma } = fakeSharingDb()
  const ctx: any = { user: { userId: 'u-bob', isAdmin: false }, prisma, req: { ip: '127.0.0.1', headers: {} } }
  const caller = sharingRouter.createCaller(ctx)
  for (const call of [
    () => caller.detail({ id: 's-docs' }), () => caller.disconnect({ pids: ['1'] }), () => caller.unblock({ ip: '10.0.0.1' }),
    () => caller.serviceAction({ action: 'restart' }), () => caller.blocks(), () => caller.service(),
  ]) await assert.rejects(call, (e: any) => e.code === 'FORBIDDEN')
}
await testSharingAdminOnlyEndpoints()

async function testOneMountIsOneSession() {
  const view = await import('../services/sharing-view.service')
  const tcon = (pid: string, at: string, over: Record<string, string> = {}) =>
    ({ user: 'theo', share: 'Movies', client: '192.168.1.47', ip: '192.168.1.47', connectedAt: at, pid, sessionId: pid, ...over })
  const grouped = view.groupSessions([
    tcon('10', '2026-11-16T10:00:02Z'), tcon('10', '2026-11-16T10:00:01Z'), tcon('11', '2026-11-16T10:00:03Z'),
    tcon('12', '2026-11-16T10:00:00Z', { share: 'Docs' }),
    tcon('13', '2026-11-16T10:00:00Z', { client: '192.168.1.50', ip: '192.168.1.50' }),
  ])
  assert.equal(grouped.length, 3, 'one line per person, share and machine')
  const movies = grouped.find(g => g.share === 'Movies' && g.ip === '192.168.1.47')!
  assert.deepEqual(movies.pids, ['10', '11'])
  assert.equal(movies.connectedAt, '2026-11-16T10:00:01Z', 'the earliest connection')
  assert.equal(view.peopleConnected(grouped), 1, 'one person on two shares and two machines')
  assert.equal(view.peopleConnected([...grouped, { ...movies, user: '', ip: '10.0.0.9' }]), 2, 'a guest counts by address')
}
await testOneMountIsOneSession()

async function testConnectedCountsEveryProtocol() {
  const view = await import('../services/sharing-view.service')
  const smb = [{ user: 'camille', share: 'Films', client: 'PC', ip: '10.0.0.2', connectedAt: '2026-11-18T10:00:00Z' }]
  assert.equal(view.peopleOnShare({ smb, nfs: ['10.0.0.7'], sftp: ['leo'] }), 3, 'one person per protocol')
  assert.equal(view.peopleOnShare({ smb, nfs: [], sftp: ['camille'] }), 1, 'one person over SMB and SFTP counts once')
  assert.equal(view.peopleOnShare({ smb: [], nfs: ['10.0.0.7', '10.0.0.8'], sftp: [] }), 2, 'NFS machines count by address')
}
await testConnectedCountsEveryProtocol()

async function testRepairPasswordVerifiesFirst() {
  const view = await import('../services/sharing-view.service')
  const { prisma } = fakeSharingDb()
  const bob = await view.viewerOf(prisma, 'u-bob')
  const synced: string[] = []
  const deps = { verify: async (_p: any, _id: string, pw: string) => pw === 'right', sync: async (_p: any, _id: string, pw: string) => { synced.push(pw); return true } }
  await assert.rejects(() => view.repairNetworkPassword(prisma, bob, 'wrong', '10.0.0.9', deps), (e: any) => e.code === 'UNAUTHORIZED')
  assert.deepEqual(synced, [], 'a wrong password never reaches the worker')
  assert.deepEqual(await view.repairNetworkPassword(prisma, bob, 'right', '10.0.0.9', deps), { ok: true })
  assert.deepEqual(synced, ['right'])
}
await testRepairPasswordVerifiesFirst()
