import bcrypt from 'bcryptjs'
import { TRPCError } from '@trpc/server'
import type { PrismaClient } from '@app/database'
import { signToken } from '../trpc/auth'
import { syncSystemPassword } from './user.service'

export async function loginUser(
  prisma: PrismaClient,
  username: string,
  password: string,
): Promise<{ token: string; userId: string }> {
  const user = await prisma.user.findUnique({
    where: { username },
    select: {
      id: true,
      password: true,
      isAdmin: true,
      isUserManager: true,
      mustChangePassword: true,
      capabilities: { select: { capability: true } },
    },
  })

  if (!user || !(await bcrypt.compare(password, user.password))) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid credentials' })
  }

  // Fire-and-forget: keeps Linux/Samba passwords in sync for accounts that
  // never changed their password since the sharing feature shipped.
  void syncSystemPassword(prisma, user.id, password)

  return { token: sessionToken(user), userId: user.id }
}

type SessionUser = { id: string; isAdmin: boolean; isUserManager: boolean; mustChangePassword: boolean; capabilities: Array<{ capability: string }> }

function sessionToken(user: SessionUser): string {
  const isUserManager = user.isAdmin || user.isUserManager
  return signToken(user.id, user.isAdmin, isUserManager, user.capabilities.map(c => c.capability), user.mustChangePassword)
}

/** The session of an account whose password was checked before (two-step sign-in). */
export async function sessionFor(prisma: PrismaClient, userId: string): Promise<{ token: string }> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, isAdmin: true, isUserManager: true, mustChangePassword: true, capabilities: { select: { capability: true } } },
  })
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid credentials' })
  return { token: sessionToken(user) }
}

/** Whether password is the account's own (a check before a sensitive change). */
export async function passwordMatches(prisma: PrismaClient, userId: string, password: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true } })
  return !!user && bcrypt.compare(password, user.password)
}
