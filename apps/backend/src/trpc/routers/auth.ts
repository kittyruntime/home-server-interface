import { z } from 'zod'
import { TRPCError } from '@trpc/server'
import { router, publicProcedure, protectedProcedure } from '../index'
import { blacklistToken } from '../auth'
import { loginUser, sessionFor } from '../../services/auth.service'
import {
  assertNotThrottled, recordLoginFailure, clearLoginFailures,
} from '../../services/login-throttle'
import { createTicket, dropTicket, takeTicketTry, twoFactorEnabled, verifyCode } from '../../services/two-factor'

export const authRouter = router({
  // The password; with two-step verification on, a ticket for the code
  // instead of the session.
  login: publicProcedure
    .input(z.object({
      username: z.string().min(1).max(64),
      password: z.string().min(1).max(128),
    }))
    .mutation(async ({ ctx, input }): Promise<{ token: string } | { twoFactor: true; ticket: string }> => {
      const ip = ctx.req.ip ?? ctx.req.headers['x-forwarded-for']?.toString()
      const throttleKeys = [
        `user:${input.username.toLowerCase()}`,
        ...(ip ? [`ip:${ip}`] : []),
      ]
      assertNotThrottled(throttleKeys)
      let userId: string | null = null
      try {
        const user = await ctx.prisma.user.findUnique({
          where: { username: input.username },
          select: { id: true },
        })
        userId = user?.id ?? null
        const result = await loginUser(ctx.prisma, input.username, input.password)
        if (await twoFactorEnabled(ctx.prisma, result.userId)) {
          // Not cleared yet: the failures count until the code is right.
          void ctx.prisma.auditLog.create({
            data: { userId, action: 'auth.login', target: input.username, ip, success: true, meta: JSON.stringify({ step: 'password' }) },
          }).catch(() => {})
          return { twoFactor: true, ticket: createTicket(result.userId) }
        }
        clearLoginFailures(throttleKeys)
        void ctx.prisma.auditLog.create({
          data: { userId, action: 'auth.login', target: input.username, ip, success: true },
        }).catch(() => {})
        return { token: result.token }
      } catch (err) {
        if (err instanceof TRPCError && err.code === 'UNAUTHORIZED') {
          recordLoginFailure(throttleKeys)
        }
        void ctx.prisma.auditLog.create({
          data: { userId, action: 'auth.login', target: input.username, ip, success: false },
        }).catch(() => {})
        throw err
      }
    }),

  // The code of the app, or a recovery code, for the ticket the password gave.
  loginCode: publicProcedure
    .input(z.object({ ticket: z.string().min(1).max(128), otp: z.string().min(1).max(32) }))
    .mutation(async ({ ctx, input }) => {
      const ip = ctx.req.ip ?? ctx.req.headers['x-forwarded-for']?.toString()
      const userId = takeTicketTry(input.ticket)
      if (!userId) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'The sign-in expired: enter your password again.' })
      const user = await ctx.prisma.user.findUnique({ where: { id: userId }, select: { username: true } })
      const throttleKeys = [`user:${(user?.username ?? userId).toLowerCase()}`, ...(ip ? [`ip:${ip}`] : [])]
      assertNotThrottled(throttleKeys)
      // Counted before the check, cleared once it succeeds: codes sent at
      // once all count.
      recordLoginFailure(throttleKeys)
      const ok = await verifyCode(ctx.prisma, userId, input.otp)
      void ctx.prisma.auditLog.create({
        data: { userId, action: 'auth.login', target: user?.username, ip, success: ok, meta: JSON.stringify({ step: 'code' }) },
      }).catch(() => {})
      if (!ok) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid code' })
      dropTicket(input.ticket)
      clearLoginFailures(throttleKeys)
      return sessionFor(ctx.prisma, userId)
    }),

  logout: protectedProcedure
    .mutation(({ ctx }) => {
      blacklistToken(ctx.user.jti)
      return { ok: true }
    }),
})
