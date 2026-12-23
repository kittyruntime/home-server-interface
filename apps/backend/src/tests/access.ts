import assert from 'node:assert/strict'
import './setup'

const { groupRouter } = await import('../trpc/routers/group')
const { permissionRouter } = await import('../trpc/routers/permission')

const context = (prisma: object, isAdmin = true) => ({ audit: {}, user: { userId: 'u', isAdmin }, prisma: { auditLog: { create: async () => ({}) }, ...prisma }, req: { ip: '127.0.0.1', headers: {} } }) as any

// Groups: one member at a time, and a taken name said in words.
{
  const members = new Set(['g:a'])
  const taken = () => { throw Object.assign(new Error('Unique constraint failed on the fields: (`name`)'), { code: 'P2002' }) }
  const db = {
    group: { create: async () => taken(), update: async ({ data }: any) => data.name === 'taken' ? taken() : { id: 'g', ...data } },
    userGroup: {
      upsert: async ({ create }: any) => { members.add(`${create.groupId}:${create.userId}`) },
      deleteMany: async ({ where }: any) => { members.delete(`${where.groupId}:${where.userId}`) },
    },
  }
  const groups = groupRouter.createCaller(context(db))
  await groups.setMember({ id: 'g', userId: 'b', member: true })
  await groups.setMember({ id: 'g', userId: 'a', member: false })
  assert.deepEqual([...members], ['g:b'], 'the others are left alone')
  assert.equal((await groups.rename({ id: 'g', name: '  family ' })).name, 'family')
  for (const call of [() => groups.create({ name: 'taken' }), () => groups.rename({ id: 'g', name: 'taken' })])
    await assert.rejects(call, (e: any) => e.code === 'CONFLICT' && e.message === 'A group with this name already exists')
  await assert.rejects(() => groups.rename({ id: 'g', name: '   ' }), (e: any) => e.code === 'BAD_REQUEST')
  await assert.rejects(() => groupRouter.createCaller(context(db, false)).setMember({ id: 'g', userId: 'b', member: true }), (e: any) => e.code === 'FORBIDDEN')
}

// Every permission, in one shape, for administrators only.
{
  const flags = { canRead: true, canWrite: false, canDelete: false, canShare: false }
  const db = {
    groupPlacePermission: { findMany: async () => [{ id: '1', groupId: 'g', placeId: 'p', ...flags }] },
    userPlacePermission: { findMany: async () => [{ id: '2', userId: 'u', placeId: 'p', ...flags }] },
  }
  assert.deepEqual(await permissionRouter.createCaller(context(db)).list(),
    [{ placeId: 'p', ...flags, subjectType: 'group', subjectId: 'g' }, { placeId: 'p', ...flags, subjectType: 'user', subjectId: 'u' }])
  await assert.rejects(() => permissionRouter.createCaller(context(db, false)).list(), (e: any) => e.code === 'FORBIDDEN')
}

// An administrator resets a forgotten password: temporary, sessions ended.
{
  const { userRouter } = await import('../trpc/routers/user')
  const { resetPassword } = await import('../services/user.service')
  const { authenticateSession } = await import('../trpc/session')
  const { signToken } = await import('../trpc/auth')
  const bcrypt = (await import('bcryptjs')).default
  const row: any = { id: 'lea', username: 'lea', sambaEnabled: true, mustChangePassword: false, isAdmin: false, isUserManager: false, capabilities: [], sessionsSince: null }
  const gone: string[] = []
  const db = {
    user: { findUnique: async ({ where }: any) => where.id === 'lea' ? row : null, update: async ({ data }: any) => Object.assign(row, data) },
    dashboardWall: { deleteMany: async () => { gone.push('walls') } },
    pushSubscription: { deleteMany: async () => { gone.push('push') } },
    apiToken: { updateMany: async ({ where, data }: any) => { assert.deepEqual(where, { userId: 'lea', revokedAt: null }); assert.ok(data.revokedAt instanceof Date); gone.push('tokens') } },
  } as any
  const token = signToken('lea', false, false, [], false)
  const session = () => authenticateSession(`Bearer ${token}`, async () => row)
  assert.ok(await session())

  assert.deepEqual(await resetPassword(db, 'lea', 'temporary-1', true, async () => true), { network: true })
  assert.ok(await bcrypt.compare('temporary-1', row.password) && row.mustChangePassword)
  assert.deepEqual(gone, ['tokens', 'walls', 'push'])
  assert.ok(await authenticateSession(`Bearer ${signToken('lea', false, false, [], true)}`, async () => row), 'one opened afterwards holds')
  // Set by hand: the reset takes long enough to end in another second.
  const opened = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).iat * 1000
  row.sessionsSince = new Date(opened + 999)
  assert.ok(await session(), 'a session opened in that same second holds')
  row.sessionsSince = new Date(opened + 1000)
  assert.equal(await session(), null, 'an older one is over')

  row.sambaEnabled = false
  assert.deepEqual(await resetPassword(db, 'lea', 'temporary-2', false, async () => false), { network: null })
  assert.equal(row.mustChangePassword, false)

  await assert.rejects(() => userRouter.createCaller(context(db, false)).resetPassword({ userId: 'lea', password: 'whatever' }), (e: any) => e.code === 'FORBIDDEN', 'not a user manager')
  await assert.rejects(() => userRouter.createCaller(context(db)).resetPassword({ userId: 'u', password: 'whatever' }), (e: any) => e.code === 'FORBIDDEN', 'not one\'s own')
  await assert.rejects(() => userRouter.createCaller(context(db)).resetPassword({ userId: 'nobody', password: 'whatever' }), (e: any) => e.code === 'NOT_FOUND')
  await assert.rejects(() => userRouter.createCaller(context(db)).resetPassword({ userId: 'lea', password: 'short' }), (e: any) => e.code === 'BAD_REQUEST')
}

// Changing one's own password ends the other sessions and keeps the access tokens.
{
  const { changePassword } = await import('../services/user.service')
  const { authenticateSession } = await import('../trpc/session')
  const { signToken } = await import('../trpc/auth')
  const bcrypt = (await import('bcryptjs')).default
  const row: any = { id: 'lea', username: 'lea', password: await bcrypt.hash('old-one', 4), mustChangePassword: true, isAdmin: false, isUserManager: false, capabilities: [], sessionsSince: null }
  const db = {
    user: { findUnique: async () => ({ ...row }), updateMany: async ({ where, data }: any) => where.password === row.password ? (Object.assign(row, data), { count: 1 }) : { count: 0 } },
    dashboardWall: { deleteMany: async () => {} },
    pushSubscription: { deleteMany: async () => {} },
    apiToken: { updateMany: async () => assert.fail('access tokens stay') },
  } as any
  await assert.rejects(() => changePassword(db, 'lea', 'wrong', 'new-one', async () => true), (e: any) => e.code === 'FORBIDDEN')
  assert.equal(row.sessionsSince, null, 'a wrong password ends nothing')
  const old = row.password
  const late = changePassword(db, 'lea', 'old-one', 'intruder', async () => assert.fail('nothing to pass on'))
  setTimeout(() => { row.password = 'reset-meanwhile' }, 20)
  await assert.rejects(late, (e: any) => e.code === 'FORBIDDEN', 'a reset in between wins')
  assert.equal(row.password, 'reset-meanwhile')
  row.password = old

  const before = Date.now()
  await changePassword(db, 'lea', 'old-one', 'new-one', async () => true)
  assert.ok(await bcrypt.compare('new-one', row.password) && !row.mustChangePassword)
  assert.ok(row.sessionsSince?.getTime() >= before, 'older sessions are over')
  assert.ok(await authenticateSession(`Bearer ${signToken('lea', false, false, [], false)}`, async () => row), 'the one signed for the caller holds')
}
