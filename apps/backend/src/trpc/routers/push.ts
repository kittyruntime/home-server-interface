import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure } from '../index'
import { pushEndpointAllowed, pushNotification, vapidKeys } from '../../services/web-push'

// Push notifications on one's own devices: each browser subscribes with the
// server's public key, and gets what its user sees in the bell.
export const pushRouter = router({
  // The public VAPID key a browser subscribes with; null when push is unavailable.
  key: protectedProcedure.query(async () => ({ publicKey: (await vapidKeys())?.publicKey ?? null })),

  devices: protectedProcedure.query(({ ctx }) =>
    ctx.prisma.pushSubscription.findMany({ where: { userId: ctx.user.userId }, select: { id: true, label: true, createdAt: true, endpoint: true }, orderBy: { createdAt: 'asc' } })),

  // Stops notifications on one of one's devices, from any of them.
  removeDevice: protectedProcedure
    .input(z.object({ id: z.string().max(64) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.prisma.pushSubscription.deleteMany({ where: { id: input.id, userId: ctx.user.userId } })
      return { ok: true }
    }),

  subscribe: protectedProcedure
    .input(z.object({
      endpoint: z.string().max(2048),
      keys: z.object({ p256dh: z.string().regex(/^[A-Za-z0-9_-]{40,200}$/), auth: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/) }),
      label: z.string().max(80).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      if (!pushEndpointAllowed(input.endpoint)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'This push service is not supported.' })
      if (!await vapidKeys()) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'HSI_SECRETS_KEY is missing from the backend configuration: run the installer again.' })
      // An endpoint belongs to one device. Another account signing in on that
      // device takes it over only with the same keys, which only that browser
      // holds: knowing an endpoint is not enough to redirect its notifications.
      const existing = await ctx.prisma.pushSubscription.findUnique({ where: { endpoint: input.endpoint } })
      if (existing && existing.userId !== ctx.user.userId && (existing.p256dh !== input.keys.p256dh || existing.auth !== input.keys.auth)) {
        throw new TRPCError({ code: 'CONFLICT', message: 'This push endpoint belongs to another device.' })
      }
      await ctx.prisma.pushSubscription.upsert({
        where: { endpoint: input.endpoint },
        create: { userId: ctx.user.userId, endpoint: input.endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth, label: input.label ?? null },
        update: { userId: ctx.user.userId, p256dh: input.keys.p256dh, auth: input.keys.auth, label: input.label ?? null },
      })
      return { ok: true }
    }),

  unsubscribe: protectedProcedure
    .input(z.object({ endpoint: z.string().max(2048) }))
    .mutation(async ({ ctx, input }) => {
      await ctx.prisma.pushSubscription.deleteMany({ where: { endpoint: input.endpoint, userId: ctx.user.userId } })
      return { ok: true }
    }),

  // A notification to the caller's own devices, to check it arrives.
  test: protectedProcedure.mutation(async ({ ctx }) => ({
    sent: await pushNotification({ severity: 'info', source: 'push.test', target: 'HSI', message: 'Notifications reach this device.', eventType: 'alert.raised' }, ctx.user.userId),
  })),
})
