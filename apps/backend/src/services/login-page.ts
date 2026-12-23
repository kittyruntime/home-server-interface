import type { PrismaClient } from '@app/database'
import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { detectImageType } from '../utils/image-sniff'
import { deleteWallpaperFile, writeWallpaperFile } from './wallpaper-storage'

// The sign-in page's own look. All of it is public: whoever reaches the page
// sees it before signing in.

/** Its image sits with the wallpapers, whose other names are account ids. */
export const LOGIN_IMAGE = 'login-page'
const MAX_IMAGE_BYTES = 8 * 1024 * 1024

const background = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('auto') }),
  z.object({ kind: z.literal('gradient'), id: z.string().regex(/^[a-z]{2,20}$/) }),
  z.object({ kind: z.literal('color'), value: z.string().regex(/^#[0-9a-fA-F]{6}$/) }),
  // Keeps the image already sent; setLoginImage sends one.
  z.object({ kind: z.literal('image') }),
])

// eslint-disable-next-line no-control-regex
const line = (max: number) => z.string().trim().max(max).regex(/^[^\u0000-\u001f\u007f]*$/, 'One line of text only')

export const loginPageInput = z.object({
  title: line(60),
  // eslint-disable-next-line no-control-regex
  message: z.string().trim().max(280).regex(/^[^\u0000-\u0009\u000b-\u001f\u007f]*$/, 'Text only'),
  layout: z.enum(['center', 'side']),
  background,
  clock: z.boolean(),
})
export type LoginPageInput = z.infer<typeof loginPageInput>

type Stored = Exclude<LoginPageInput['background'], { kind: 'image' }> | { kind: 'image'; ext: string }

function parseBackground(json: string): Stored {
  try {
    const raw = JSON.parse(json) as Stored
    if (raw?.kind === 'image') return ['png', 'jpg', 'webp'].includes(raw.ext) ? { kind: 'image', ext: raw.ext } : { kind: 'auto' }
    const ok = background.safeParse(raw)
    return ok.success ? ok.data as Stored : { kind: 'auto' }
  } catch { return { kind: 'auto' } }
}

export interface LoginPageView extends Omit<LoginPageInput, 'background'> {
  background: Exclude<Stored, { kind: 'image' }> | { kind: 'image'; version: string }
}

const row = (prisma: PrismaClient) =>
  // A database restored from an older backup has no such table until the next
  // update: signing in must still work.
  prisma.loginPage.findUnique({ where: { id: 1 } }).catch(() => null)

export async function loginPage(prisma: PrismaClient): Promise<LoginPageView> {
  const r = await row(prisma)
  if (!r) return { title: '', message: '', layout: 'center', background: { kind: 'auto' }, clock: true }
  const bg = parseBackground(r.background)
  return {
    title: r.title, message: r.message, layout: r.layout === 'side' ? 'side' : 'center', clock: r.clock,
    background: bg.kind === 'image' ? { kind: 'image', version: String(r.updatedAt.getTime()) } : bg,
  }
}

export async function loginImageExt(prisma: PrismaClient): Promise<string | null> {
  const bg = parseBackground((await row(prisma))?.background ?? '')
  return bg.kind === 'image' ? bg.ext : null
}

/** `image` (base64) comes with a background of kind image to replace the one kept. */
export async function saveLoginPage(prisma: PrismaClient, input: LoginPageInput, image?: string): Promise<LoginPageView> {
  const before = await loginImageExt(prisma)
  let bg: Stored
  if (input.background.kind !== 'image') bg = input.background
  else if (image !== undefined) {
    const data = Buffer.from(image, 'base64')
    if (!data.length || data.length > MAX_IMAGE_BYTES) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Image must be 1 byte to 8 MB' })
    const type = detectImageType(data)
    if (!type) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Unrecognized image format (PNG/JPEG/WEBP only)' })
    bg = { kind: 'image', ext: type === 'jpeg' ? 'jpg' : type }
    await writeWallpaperFile(LOGIN_IMAGE, bg.ext, data)
  } else if (before) bg = { kind: 'image', ext: before }
  else throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose an image first' })

  const data = { title: input.title, message: input.message, layout: input.layout, clock: input.clock, background: JSON.stringify(bg) }
  await prisma.loginPage.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data })
  // Last, so a failure never leaves the page without its image.
  if (before && !(bg.kind === 'image' && bg.ext === before)) await deleteWallpaperFile(LOGIN_IMAGE, before)
  return loginPage(prisma)
}
