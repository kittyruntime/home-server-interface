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
