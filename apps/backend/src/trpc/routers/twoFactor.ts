import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure, userManagerProcedure } from '../index'
import { passwordMatches } from '../../services/auth.service'
import {
  confirmEnrollment, disableTwoFactor, regenerateRecoveryCodes, startEnrollment, twoFactorStatus, verifyCode,
} from '../../services/two-factor'

// Two-step verification of one's own sign-in, and its reset by a user manager
// for an account that lost its phone and its recovery codes. Closed to AI
// assistants and access tokens (closedToApiTokens).

const otp = z.string().min(1).max(32)

async function assertPassword(prisma: Parameters<typeof passwordMatches>[0], userId: string, password: string) {
  if (!await passwordMatches(prisma, userId, password)) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Wrong password' })
}

async function assertCode(prisma: Parameters<typeof verifyCode>[0], userId: string, code: string) {
  if (!await verifyCode(prisma, userId, code)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid code' })
}

export const twoFactorRouter = router({
  status: protectedProcedure.query(({ ctx }) => twoFactorStatus(ctx.prisma, ctx.user.userId)),

  // A new secret to scan, after the password.
  setup: protectedProcedure
    .input(z.object({ password: z.string().min(1).max(128) }))
    .mutation(async ({ ctx, input }) => {
      await assertPassword(ctx.prisma, ctx.user.userId, input.password)
      const user = await ctx.prisma.user.findUnique({ where: { id: ctx.user.userId }, select: { username: true } })
      const host = (ctx.req.headers.host ?? '').replace(/:\d+$/, '').slice(0, 64)
      return startEnrollment(ctx.prisma, ctx.user.userId, user?.username ?? 'user', host)
    }),

  // On with a first code; the recovery codes, shown once.
  confirm: protectedProcedure
    .input(z.object({ otp }))
    .mutation(async ({ ctx, input }) => ({ recoveryCodes: await confirmEnrollment(ctx.prisma, ctx.user.userId, input.otp) })),

  regenerateRecoveryCodes: protectedProcedure
    .input(z.object({ otp }))
    .mutation(async ({ ctx, input }) => {
      await assertCode(ctx.prisma, ctx.user.userId, input.otp)
      return { recoveryCodes: await regenerateRecoveryCodes(ctx.prisma, ctx.user.userId) }
    }),

  disable: protectedProcedure
    .input(z.object({ password: z.string().min(1).max(128), otp }))
    .mutation(async ({ ctx, input }) => {
      await assertPassword(ctx.prisma, ctx.user.userId, input.password)
      await assertCode(ctx.prisma, ctx.user.userId, input.otp)
      await disableTwoFactor(ctx.prisma, ctx.user.userId)
      return { ok: true }
    }),

  // Turns it off for another account; it signs in with its password alone
  // until it sets it up again.
  reset: userManagerProcedure
    .input(z.object({ userId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // One's own needs the password and a code (twoFactor.disable).
      if (input.userId === ctx.user.userId) throw new TRPCError({ code: 'FORBIDDEN', message: 'Turn off your own two-step verification from your profile.' })
      const target = await ctx.prisma.user.findUnique({ where: { id: input.userId }, select: { isAdmin: true, username: true } })
      if (!target) throw new TRPCError({ code: 'NOT_FOUND' })
      if (target.isAdmin && !ctx.user.isAdmin) throw new TRPCError({ code: 'FORBIDDEN', message: 'Cannot edit admin users' })
      ctx.audit = { ...ctx.audit, target: target.username }
      await disableTwoFactor(ctx.prisma, input.userId)
      return { ok: true }
    }),

  // Which accounts have it on, for the user list.
  enabledUsers: userManagerProcedure.query(async ({ ctx }) =>
    (await ctx.prisma.userTwoFactor.findMany({ where: { enabledAt: { not: null } }, select: { userId: true } })).map(r => r.userId)),
})
