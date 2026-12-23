import { z } from 'zod'
import { adminProcedure, publicProcedure, router } from '../index'
import { loginPage, loginPageInput, saveLoginPage } from '../../services/login-page'

// How the sign-in page looks: read before anyone signs in, set by an administrator.
export const loginPageRouter = router({
  get: publicProcedure.query(({ ctx }) => loginPage(ctx.prisma)),

  set: adminProcedure
    .input(loginPageInput.extend({ image: z.string().max(12 * 1024 * 1024).optional() }))
    .mutation(({ ctx, input: { image, ...page } }) => saveLoginPage(ctx.prisma, page, image)),
})
