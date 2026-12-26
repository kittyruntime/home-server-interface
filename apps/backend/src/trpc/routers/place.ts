import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure, adminProcedure } from '../index'
import { requestSync } from '../../worker'
import { setUpNewPlace, syncSharesBestEffort } from '../../services/sharing.service'
import { trashRequest } from '../../services/trash'

async function accessiblePlaceIds(
  ctx: { prisma: any; user: { userId: string; isAdmin: boolean } },
): Promise<string[]> {
  const userGroups = await ctx.prisma.userGroup.findMany({
    where: { userId: ctx.user.userId },
    select: { groupId: true },
  })
  const groupIds = userGroups.map((g: { groupId: string }) => g.groupId)

  const [userPerms, groupPerms] = await Promise.all([
    ctx.prisma.userPlacePermission.findMany({
      where: { userId: ctx.user.userId, canRead: true },
      select: { placeId: true },
    }),
    groupIds.length > 0
      ? ctx.prisma.groupPlacePermission.findMany({
        where: { groupId: { in: groupIds }, canRead: true },
        select: { placeId: true },
      })
      : Promise.resolve([]),
  ])

  return [
    ...new Set([
      ...userPerms.map((p: { placeId: string }) => p.placeId),
      ...groupPerms.map((p: { placeId: string }) => p.placeId),
    ]),
  ] as string[]
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
// Built at runtime: the v flag is newer than the TypeScript target, not than Node 22.
const RGI_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v')

function isSingleEmoji(value: string): boolean {
  return [...graphemes.segment(value)].length === 1 && RGI_EMOJI.test(value)
}

export const placeRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    if (ctx.user.isAdmin) {
      return ctx.prisma.place.findMany({ orderBy: { createdAt: 'asc' } })
    }
    const ids = await accessiblePlaceIds(ctx)
    return ctx.prisma.place.findMany({
      where: { id: { in: ids } },
      orderBy: { createdAt: 'asc' },
    })
  }),

  create: adminProcedure
    .input(z.object({ name: z.string().trim().min(1).max(100), path: z.string().trim().min(1) }))
    .mutation(async ({ ctx, input }) => {
      try {
        const result = await requestSync<{ type: string }>('root.fs.stat', { path: input.path })
        if (result.type !== 'dir') {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Path is not a directory' })
        }
      } catch (e) {
        if (e instanceof TRPCError) throw e
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Path does not exist' })
      }

      if (await ctx.prisma.place.findUnique({ where: { path: input.path }, select: { id: true } }))
        throw new TRPCError({ code: 'CONFLICT', message: 'This folder is already a place' })

      const place = await ctx.prisma.place.create({ data: { name: input.name, path: input.path } })
      await setUpNewPlace(ctx.prisma, place.path)
      return place
    }),

  // One emoji shown for the place instead of the folder icon; null removes it.
  setIcon: adminProcedure
    .input(z.object({
      id: z.string(),
      icon: z.string().max(32).refine(isSingleEmoji, 'Use a single emoji').nullable(),
    }))
    .mutation(({ ctx, input }) =>
      ctx.prisma.place.update({ where: { id: input.id }, data: { icon: input.icon } })),

  // The trash of a place (#200): on or off, and how long items stay. Turning it
  // off either empties it or keeps what is there until emptied by hand.
  setTrash: adminProcedure
    .input(z.object({
      id: z.string(),
      enabled: z.boolean(),
      retentionDays: z.number().int().min(1).max(3650).nullable(),
      emptyExisting: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const place = await ctx.prisma.place.findUnique({ where: { id: input.id } })
      if (!place) throw new TRPCError({ code: 'NOT_FOUND', message: 'Place not found' })
      ctx.audit.target = place.name
      if (!input.enabled && place.trashEnabled && input.emptyExisting) {
        try {
          await trashRequest({ op: 'empty', placeRoot: place.path }, 300_000)
        } catch (e: any) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: e?.message ?? 'Could not empty the trash' })
        }
      }
      return ctx.prisma.place.update({
        where: { id: input.id },
        data: { trashEnabled: input.enabled, trashRetentionDays: input.retentionDays },
      })
    }),

  rename: adminProcedure
    .input(z.object({ id: z.string(), name: z.string().trim().min(1).max(100) }))
    .mutation(async ({ ctx, input }) => {
      ctx.audit.target = input.name
      return ctx.prisma.place.update({ where: { id: input.id }, data: { name: input.name } })
    }),

  mkdir: adminProcedure
    .input(z.object({ path: z.string().min(1) }))
    .mutation(async ({ input }) => {
      try {
        await requestSync('root.fs.mkdirp', { path: input.path })
      } catch (e: any) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: e?.message ?? 'Failed to create directory' })
      }
      return { ok: true }
    }),

  delete: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Cascade removes the Place's Share row; the follow-up sync drops it
      // from Samba as well.
      const result = await ctx.prisma.place.delete({ where: { id: input.id } })
      void syncSharesBestEffort(ctx.prisma)
      return result
    }),
})

export { accessiblePlaceIds }
