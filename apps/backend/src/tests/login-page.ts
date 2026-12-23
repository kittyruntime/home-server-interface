import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import './setup'

const dir = mkdtempSync(path.join(tmpdir(), 'hsi-login-'))
process.env.WALLPAPER_DIR = dir
const { loginPageRouter } = await import('../trpc/routers/loginPage')
const { redactForAudit } = await import('../trpc/index')

let row: any = null
const prisma = {
  auditLog: { create: async () => ({}) },
  loginPage: {
    findUnique: async () => row,
    upsert: async ({ create, update }: any) => { row = { ...(row ? { ...row, ...update } : create), updatedAt: new Date() } },
  },
}
const caller = (user: object | null) => loginPageRouter.createCaller({ audit: {}, user, prisma, req: { ip: '127.0.0.1', headers: {} } } as any)
const admin = caller({ userId: 'a', isAdmin: true }), visitor = caller(null)
const page = { title: '', message: '', layout: 'center' as const, background: { kind: 'auto' as const }, clock: true }
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]).toString('base64')
const webp = Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(16)]).toString('base64')
const bad = (e: any) => e.code === 'BAD_REQUEST'

try {
  assert.deepEqual(await visitor.get(), page, 'its own look, without signing in')
  await assert.rejects(() => visitor.set(page), (e: any) => e.code === 'UNAUTHORIZED')
  await assert.rejects(() => caller({ userId: 'b', isAdmin: false, isUserManager: true }).set(page), (e: any) => e.code === 'FORBIDDEN')

  const saved = await admin.set({ ...page, title: '  Maison  ', message: 'Two\nlines', layout: 'side', background: { kind: 'gradient', id: 'aurora' }, clock: false })
  assert.deepEqual(saved, { title: 'Maison', message: 'Two\nlines', layout: 'side', background: { kind: 'gradient', id: 'aurora' }, clock: false })
  assert.deepEqual(await visitor.get(), saved)

  await assert.rejects(() => admin.set({ ...page, title: 'x'.repeat(61) }), bad)
  await assert.rejects(() => admin.set({ ...page, title: 'a\nb' }), bad)
  await assert.rejects(() => admin.set({ ...page, background: { kind: 'color', value: 'red;}' } }), bad)
  await assert.rejects(() => admin.set({ ...page, background: { kind: 'image' } }), bad, 'no image yet')
  await assert.rejects(() => admin.set({ ...page, background: { kind: 'image' }, image: Buffer.from('<svg onload=1></svg>').toString('base64') }), bad)
  assert.deepEqual(readdirSync(dir), [], 'nothing refused is kept')

  const withImage = await admin.set({ ...page, background: { kind: 'image' }, image: png })
  assert.equal(withImage.background.kind, 'image')
  assert.deepEqual(readdirSync(dir), ['login-page.png'])
  await admin.set({ ...page, title: 'Kept', background: { kind: 'image' } })
  assert.deepEqual(readdirSync(dir), ['login-page.png'], 'the image stays when only the text changes')
  await admin.set({ ...page, background: { kind: 'image' }, image: webp })
  assert.deepEqual(readdirSync(dir), ['login-page.webp'], 'one image at a time')
  await admin.set(page)
  assert.deepEqual(readdirSync(dir), [])

  // What a later release may have written, and a table that is not there yet.
  row = { ...row, layout: 'cards', background: '{"kind":"video"}' }
  assert.deepEqual(await visitor.get(), page)
  prisma.loginPage.findUnique = async () => { throw new Error('no such table') }
  assert.deepEqual(await visitor.get(), page)

  // The audit log says an image was sent, without a copy of it.
  assert.deepEqual(redactForAudit({ title: 'a', image: 'A'.repeat(50_000) }), { title: 'a', image: '[50000 characters]' })
} finally { rmSync(dir, { recursive: true, force: true }) }
