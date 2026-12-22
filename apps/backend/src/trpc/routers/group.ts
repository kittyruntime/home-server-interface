import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { router, adminProcedure } from '../index'
import { syncSharesBestEffort } from '../../services/sharing.service'

const groupName = z.string().trim().min(1).max(64)

// The name is unique: say so rather than show the database's error.
async function named<T>(write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (e) {
    if ((e as { code?: unknown })?.code === 'P2002') throw new TRPCError({ code: 'CONFLICT', message: 'A group with this name already exists' })
    throw e
  }
}

export const groupRouter = router({
  list: adminProcedure.query(({ ctx }) =>
    ctx.prisma.group.findMany({
      select: { id: true, name: true, createdAt: true, members: { select: { userId: true } } },
      orderBy: { name: 'asc' },
    }),
  ),

  create: adminProcedure
    .input(z.object({ name: groupName }))
    .mutation(({ ctx, input }) => named(ctx.prisma.group.create({ data: { name: input.name } }))),

  rename: adminProcedure
    .input(z.object({ id: z.string(), name: groupName }))
    .mutation(({ ctx, input }) => {
      ctx.audit.target = input.name
      return named(ctx.prisma.group.update({ where: { id: input.id }, data: { name: input.name } }))
    }),

  delete: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Cascade removes the group's GroupPlacePermission rows, so users who had
      // share access only through this group lose it: resync so smb.conf drops
      // them from valid/write lists instead of leaving stale network access.
      const r = await ctx.prisma.group.delete({ where: { id: input.id } })
      void syncSharesBestEffort(ctx.prisma)
      return r
    }),

  // One person in or out, whatever else changed in the group meanwhile.
  setMember: adminProcedure
    .input(z.object({ id: z.string(), userId: z.string(), member: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const key = { userId: input.userId, groupId: input.id }
      if (input.member) await ctx.prisma.userGroup.upsert({ where: { userId_groupId: key }, create: key, update: {} })
      else await ctx.prisma.userGroup.deleteMany({ where: key })
      void syncSharesBestEffort(ctx.prisma)
      return { ok: true }
    }),

  setMembers: adminProcedure
    .input(z.object({ id: z.string(), userIds: z.array(z.string()) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.prisma.$transaction([
        ctx.prisma.userGroup.deleteMany({ where: { groupId: input.id } }),
        ctx.prisma.userGroup.createMany({ data: input.userIds.map(userId => ({ userId, groupId: input.id })) }),
      ])
      void syncSharesBestEffort(ctx.prisma)
      return { ok: true }
    }),
})
