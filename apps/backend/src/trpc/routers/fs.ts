import { z } from 'zod'
import { assertVolumeAvailable } from '../../services/volume-guard'
import crypto from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, normalize, dirname } from 'node:path'
import { TRPCError } from '@trpc/server'
import { router, protectedProcedure, adminProcedure } from '../index'
import { accessiblePlaceIds } from './place'
import { publishJob, requestSync, requestRead, writeChunk } from '../../worker'
import { isWithinRoot } from '../../utils/fs-guard'
import { looksBinary } from '../../utils/text-sniff'
import { signFileToken } from '../auth'
import { isTrashEntry, placeOf, trashRequest, type TrashEntry } from '../../services/trash'
import { rankFound, type Found } from '../../services/search-rank'

// Hard cap on what the text/code preview will read into memory and hand to
// the frontend editor, checked via stat() *before* reading, so an
// oversized file never gets pulled into memory for this path.
const MAX_TEXT_PREVIEW_BYTES = 3 * 1024 * 1024

// ── Shared helpers ────────────────────────────────────────────────────────────

export async function getLinuxUser(ctx: { prisma: any; user: { userId: string } }): Promise<string | null> {
  const u = await ctx.prisma.user.findUnique({
    where:  { id: ctx.user.userId },
    select: { username: true },
  })
  return u?.username ?? null
}

// Returns the matched Place's root path so callers can pass it to the
// worker for symlink-aware containment checks, or null when the caller is
// an admin (unrestricted: no containment check performed by the worker).
export async function checkPathPerm(
  ctx: { prisma: any; user: { userId: string; isAdmin: boolean } },
  path: string,
  flag: 'canRead' | 'canWrite' | 'canDelete' | 'canShare',
): Promise<string | null> {
  if (flag === 'canWrite' || flag === 'canDelete') await assertVolumeAvailable(path)
  if (ctx.user.isAdmin) return null

  const places = await ctx.prisma.place.findMany()
  const place  = places.find(
    (p: { path: string }) => path === p.path || path.startsWith(p.path + '/'),
  )
  if (!place) throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied' })

  const userGroups = await ctx.prisma.userGroup.findMany({
    where: { userId: ctx.user.userId }, select: { groupId: true },
  })
  const groupIds = userGroups.map((g: { groupId: string }) => g.groupId)

  const [userPerm, groupPerm] = await Promise.all([
    ctx.prisma.userPlacePermission.findFirst({
      where: { userId: ctx.user.userId, placeId: place.id, [flag]: true },
    }),
    groupIds.length > 0
      ? ctx.prisma.groupPlacePermission.findFirst({
        where: { groupId: { in: groupIds }, placeId: place.id, [flag]: true },
      })
      : null,
  ])

  if (!userPerm && !groupPerm) throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied' })
  return place.path
}

// Map worker error codes to tRPC errors.
export function mapWorkerError(e: any): TRPCError {
  if (e instanceof TRPCError) return e
  switch (e?.code) {
    case 'EACCES': return new TRPCError({ code: 'FORBIDDEN',   message: 'Permission denied' })
    case 'ENOENT': return new TRPCError({ code: 'NOT_FOUND',   message: 'Not found' })
    case 'EEXIST': return new TRPCError({ code: 'CONFLICT',    message: 'Destination already exists' })
    default:       return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: e?.message ?? 'Unknown error' })
  }
}

// ── list (sync, request-reply) ────────────────────────────────────────────────

type FsEntry = { name: string; path: string; type: 'dir' | 'file'; size: number | null; mtime: string }

async function listAsProcess(dirPath: string): Promise<FsEntry[]> {
  const names = await readdir(dirPath)
  const entries = await Promise.all(
    names.map(async name => {
      const fullPath = join(dirPath, name)
      try {
        const s = await stat(fullPath)
        return {
          name, path: fullPath,
          type: s.isDirectory() ? ('dir' as const) : ('file' as const),
          size: s.isFile() ? s.size : null,
          mtime: s.mtime.toISOString(),
        }
      } catch { return null }
    }),
  )
  return entries.filter((e): e is FsEntry => e !== null)
}

function sortEntries(entries: FsEntry[]): FsEntry[] {
  return entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })
}

// ── Router ────────────────────────────────────────────────────────────────────

// A name already taken where items are copied or moved: number the new one,
// replace the existing item, or skip it (apps/root-worker/fs.go). Without a
// choice a copy numbers it and a move refuses, as before.
const zConflict = z.enum(['rename', 'replace', 'skip'])

/**
 * Replacing deletes the item already there: it needs the right to delete it,
 * and in a place with a trash it goes there first (recoverable), the copy or
 * move then landing on a free name. Returns the choice to send the worker.
 */
async function prepareReplace(ctx: Parameters<typeof checkPathPerm>[0], src: string, dstDir: string, linuxUser: string | null): Promise<'rename' | 'replace'> {
  const target = normalize(`${dstDir}/${src.split('/').pop()}`)
  await checkPathPerm(ctx, target, 'canDelete')
  const place = placeOf(await ctx.prisma.place.findMany(), target) as { path: string; trashEnabled: boolean } | null
  if (!place?.trashEnabled || target === place.path) return 'replace'
  try {
    await trashRequest({ op: 'trash', placeRoot: place.path, path: target, deletedBy: linuxUser ?? '', linuxUsername: linuxUser ?? '' })
  } catch (e: any) {
    if (e?.code !== 'ENOENT') throw mapWorkerError(e)
  }
  return 'rename'
}

export const fsRouter = router({

  // ── list (sync) ─────────────────────────────────────────────────────────────
  list: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      if (!p.startsWith('/') || p.includes('\0')) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid path' })

      let allowedRoot: string | null = null
      if (!ctx.user.isAdmin) {
        const ids    = await accessiblePlaceIds(ctx)
        const places = await ctx.prisma.place.findMany({ where: { id: { in: ids } } })
        const place  = places.find((pl: { path: string }) => p === pl.path || p.startsWith(pl.path + '/'))
        if (!place) throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied' })
        allowedRoot = place.path
      }

      const linuxUser = await getLinuxUser(ctx)
      try {
        if (!linuxUser) {
          if (allowedRoot && !(await isWithinRoot(p, allowedRoot))) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied' })
          }
          return sortEntries((await listAsProcess(p)).filter(e => !isTrashEntry(e)))
        }
        const entries = await requestSync<FsEntry[]>('root.fs.list', { path: p, linuxUsername: linuxUser, allowedRoot: allowedRoot ?? '' })
        return sortEntries(entries.filter(e => !isTrashEntry(e)))
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  // ── stat (sync) ──────────────────────────────────────────────────────────────
  stat: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)
      try {
        return await requestSync<{
          mode: string; owner: string; group: string; uid: number; gid: number; type: string; size: number | null
          mtime: string; ctime: string
          // #198: btime only where the filesystem records it; linkTarget for symlinks.
          atime?: string; btime?: string; nlink: number; linkTarget?: string; mime?: string
        }>('root.fs.stat', { path: p, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '' })
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  // ── diskUsage (sync): filesystem capacity for a Place path ─────────────────
  diskUsage: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      try {
        return await requestSync<{ total: number; free: number; fsType?: string; mountPoint?: string; source?: string }>(
          'root.fs.diskusage',
          { path: p, allowedRoot: allowedRoot ?? '' },
        )
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  // ── details (sync, on demand, #198): folder size, SHA-256 or media info.
  // Run as the user with a deadline in the worker; never on dialog open.
  details: protectedProcedure
    .input(z.object({ path: z.string(), kind: z.enum(['folderSize', 'checksum', 'media']) }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)
      try {
        return await requestSync<
          | { files: number; folders: number; bytes: number; partial: boolean }
          | { sha256: string }
          | { width?: number; height?: number; duration?: number; format?: string; video?: string; audio?: string; probed: boolean }
        >('root.fs.details', { path: p, kind: input.kind, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '' }, 100_000)
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  // ── previous versions available (sync): whether the folder's volume has any
  // snapshot; the menu offers previous versions only then. False on any error.
  versionsAvailable: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      try {
        return await requestSync<{ available: boolean }>('root.fs.versionsAvailable', { path: p, allowedRoot: allowedRoot ?? '' }, 15_000)
      } catch {
        return { available: false }
      }
    }),

  // ── previous versions (sync): what the snapshots of the volume hold, read
  // with the user's own rights; a restore is a copy beside the current file.
  versions: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)
      try {
        return await requestSync<{ versions: Array<{ snapshot: string; engine: 'zfs' | 'lvm'; created: number; kind: 'file' | 'dir'; size: number; mtime: number }> }>(
          'root.fs.versions', { path: p, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '' }, 60_000)
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  versionLs: protectedProcedure
    .input(z.object({ path: z.string(), snapshot: z.string().min(1).max(512) }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)
      try {
        return await requestSync<{ entries: Array<{ name: string; kind: string; size: number; mtime: number }>; truncated: boolean }>(
          'root.fs.versionLs', { path: p, snapshot: input.snapshot, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '' }, 60_000)
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  versionRestore: protectedProcedure
    .input(z.object({ path: z.string(), snapshot: z.string().min(1).max(512) }))
    .mutation(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, dirname(p), 'canWrite')
      await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)
      try {
        return await requestSync<{ name: string }>(
          'root.fs.versionRestore', { path: p, snapshot: input.snapshot, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '' }, 600_000)
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  // ── quota (sync): the quota that applies to the user in a folder of a ZFS
  // dataset: the dataset's own, and the account's (userquota@).
  quota: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)
      try {
        return await requestSync<{ zfs: boolean; dataset?: string; userUsed?: number; userQuota?: number }>(
          'root.fs.quota', { path: p, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '' }, 10_000)
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  // ── createFileToken (sync): mint a short-lived, path-scoped token for the
  // /files/download URL (img/video/audio src, download links) ─────────────────
  createFileToken: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      await checkPathPerm(ctx, p, 'canRead')
      return { token: signFileToken(ctx.user.userId, p) }
    }),

  // ── readText (sync): preview/edit content, with a binary + size guard ───────
  readText: protectedProcedure
    .input(z.object({ path: z.string() }))
    .query(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)

      let size: number | null
      try {
        if (linuxUser) {
          const s = await requestSync<{ type: string; size: number | null }>(
            'root.fs.stat',
            { path: p, linuxUsername: linuxUser, allowedRoot: allowedRoot ?? '' },
          )
          if (s.type !== 'file') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a file' })
          size = s.size
        } else {
          if (allowedRoot && !(await isWithinRoot(p, allowedRoot))) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Access denied' })
          }
          const s = await stat(p)
          if (!s.isFile()) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Not a file' })
          size = s.size
        }
      } catch (e: any) {
        throw mapWorkerError(e)
      }

      if (size != null && size > MAX_TEXT_PREVIEW_BYTES) {
        return { ok: false as const, reason: 'too-large' as const, size }
      }

      let data: Buffer
      try {
        data = linuxUser
          ? await requestRead(p, linuxUser, allowedRoot ?? '')
          : await readFile(p)
      } catch (e: any) {
        throw mapWorkerError(e)
      }

      if (looksBinary(data)) {
        return { ok: false as const, reason: 'binary' as const, size: data.length }
      }

      return { ok: true as const, content: data.toString('utf-8'), size: data.length }
    }),

  // ── writeText (async): save editor content, reusing the upload pipeline ────
  //
  // There's no "overwrite whole file" worker command; this reuses the exact
  // same offset-write + finalize path as a real file upload (single
  // in-memory chunk at offset 0 into a temp file), which already
  // truncates-and-overwrites an existing destination file via the atomic
  // rename in apps/root-worker/fs.go doFinalize. Zero changes to the
  // root-worker needed. Unlike a real upload, the whole buffer is already in
  // memory here, so the expected SHA-256 is computed directly instead of
  // being supplied by the client; the finalize job still verifies it before
  // renaming into place.
  writeText: protectedProcedure
    .input(z.object({ path: z.string(), content: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canWrite')
      const linuxUser = await getLinuxUser(ctx)
      if (!linuxUser) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'User has no Linux account configured' })
      }

      const uploadId = crypto.randomUUID()
      const destDir  = dirname(p)
      const tempPath = join(destDir, `.upload-${uploadId}.part`)
      const data     = Buffer.from(input.content, 'utf-8')

      try {
        await writeChunk({
          uploadId, offset: 0,
          destDir, linuxUsername: linuxUser, allowedRoot: allowedRoot ?? '',
          data,
        })
      } catch (e: any) {
        throw mapWorkerError(e)
      }

      const expectedSha = crypto.createHash('sha256').update(data).digest('hex')

      const jobId = await publishJob(
        'fs.finalize',
        {
          linuxUsername: linuxUser,
          tempFile:    tempPath,
          destFile:    p,
          allowedRoot: allowedRoot ?? '',
          expectedSha,
        },
        ctx.user.userId,
        { dst: p },
      )
      return { jobId }
    }),

  // ── mkdir (async) ────────────────────────────────────────────────────────────
  mkdir: protectedProcedure
    .input(z.object({ parentPath: z.string(), name: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => {
      const parent = normalize(input.parentPath)
      const allowedRoot = await checkPathPerm(ctx, parent, 'canWrite')
      const linuxUser = await getLinuxUser(ctx)
      const jobId = await publishJob('fs.mkdir', { linuxUsername: linuxUser ?? '', parentPath: parent, name: input.name, allowedRoot: allowedRoot ?? '' }, ctx.user.userId)
      return { jobId }
    }),

  // ── touch (async): create an empty file ──────────────────────────────────────
  touch: protectedProcedure
    .input(z.object({ parentPath: z.string(), name: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => {
      const parent = normalize(input.parentPath)
      const allowedRoot = await checkPathPerm(ctx, parent, 'canWrite')
      const linuxUser = await getLinuxUser(ctx)
      const jobId = await publishJob('fs.touch', { linuxUsername: linuxUser ?? '', parentPath: parent, name: input.name, allowedRoot: allowedRoot ?? '' }, ctx.user.userId)
      return { jobId }
    }),

  // ── copy (async) ─────────────────────────────────────────────────────────────
  copy: protectedProcedure
    .input(z.object({ src: z.string(), dstDir: z.string(), onConflict: zConflict.optional() }))
    .mutation(async ({ ctx, input }) => {
      const src    = normalize(input.src)
      const dstDir = normalize(input.dstDir)
      const srcRoot = await checkPathPerm(ctx, src,    'canRead')
      const dstRoot = await checkPathPerm(ctx, dstDir, 'canWrite')
      const linuxUser = await getLinuxUser(ctx)
      const onConflict = input.onConflict === 'replace' ? await prepareReplace(ctx, src, dstDir, linuxUser) : input.onConflict ?? 'rename'
      const jobId = await publishJob('fs.copy', { linuxUsername: linuxUser ?? '', src, dstDir, allowedRoot: srcRoot ?? '', dstAllowedRoot: dstRoot ?? '', onConflict }, ctx.user.userId, { src, dst: dstDir })
      return { jobId }
    }),

  // ── move (async) ─────────────────────────────────────────────────────────────
  move: protectedProcedure
    .input(z.object({ src: z.string(), dstDir: z.string(), onConflict: zConflict.optional() }))
    .mutation(async ({ ctx, input }) => {
      const src    = normalize(input.src)
      const dstDir = normalize(input.dstDir)
      const srcRoot = await checkPathPerm(ctx, src,    'canWrite')
      const dstRoot = await checkPathPerm(ctx, dstDir, 'canWrite')
      const linuxUser = await getLinuxUser(ctx)
      const onConflict = input.onConflict === 'replace' ? await prepareReplace(ctx, src, dstDir, linuxUser) : input.onConflict ?? ''
      const jobId = await publishJob('fs.move', { linuxUsername: linuxUser ?? '', src, dstDir, allowedRoot: srcRoot ?? '', dstAllowedRoot: dstRoot ?? '', onConflict }, ctx.user.userId, { src, dst: dstDir })
      return { jobId }
    }),

  // ── rename (async) ───────────────────────────────────────────────────────────
  rename: protectedProcedure
    .input(z.object({ path: z.string(), newName: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => {
      const p = normalize(input.path)
      if (input.newName.includes('/') || input.newName === '.' || input.newName === '..') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid name' })
      }
      const allowedRoot = await checkPathPerm(ctx, p, 'canWrite')
      const linuxUser = await getLinuxUser(ctx)
      const jobId = await publishJob('fs.rename', { linuxUsername: linuxUser ?? '', path: p, newName: input.newName, allowedRoot: allowedRoot ?? '' }, ctx.user.userId)
      return { jobId }
    }),

  // ── delete (async) ───────────────────────────────────────────────────────────
  // In a place with a trash (#200) an item moves there, unless `permanent`;
  // elsewhere, and inside the trash itself, it is removed for good.
  delete: protectedProcedure
    .input(z.object({ path: z.string(), permanent: z.boolean().optional() }))
    .mutation(async ({ ctx, input }): Promise<{ jobId: string | null; trashed?: { placeId: string; entry: TrashEntry } }> => {
      const p = normalize(input.path)
      const allowedRoot = await checkPathPerm(ctx, p, 'canDelete')
      const linuxUser = await getLinuxUser(ctx)
      if (!input.permanent) {
        const place = placeOf(await ctx.prisma.place.findMany(), p) as { id: string; path: string; trashEnabled: boolean } | null
        if (place?.trashEnabled && p !== place.path) {
          try {
            const entry = await trashRequest<TrashEntry>({
              op: 'trash', placeRoot: place.path, path: p, deletedBy: linuxUser ?? '', linuxUsername: linuxUser ?? '',
            })
            return { jobId: null, trashed: { placeId: place.id, entry } }
          } catch (e) {
            throw mapWorkerError(e)
          }
        }
      }
      const jobId = await publishJob('fs.delete', { linuxUsername: linuxUser ?? '', path: p, allowedRoot: allowedRoot ?? '' }, ctx.user.userId, { src: p })
      return { jobId }
    }),

  // ── zip (async) ──────────────────────────────────────────────────────────────
  zip: protectedProcedure
    .input(z.object({
      paths:   z.array(z.string()).min(1),
      destDir: z.string(),
      name:    z.string().min(1).max(255)
        .refine(n => !n.includes('/') && !n.includes('\\') && n !== '.' && n !== '..' && !n.includes('\x00'), 'invalid archive name'),
    }))
    .mutation(async ({ ctx, input }) => {
      const destDir = normalize(input.destDir)
      const paths   = input.paths.map(p => normalize(p))
      const allowedRoot = await checkPathPerm(ctx, destDir, 'canWrite')
      for (const p of paths) await checkPathPerm(ctx, p, 'canRead')
      const linuxUser = await getLinuxUser(ctx)
      const jobId = await publishJob(
        'fs.zip',
        { linuxUsername: linuxUser ?? '', paths, dstDir: destDir, name: input.name, allowedRoot: allowedRoot ?? '' },
        ctx.user.userId,
        { dst: destDir, name: input.name, count: paths.length },
      )
      return { jobId }
    }),

  // ── unzip (async) ────────────────────────────────────────────────────────────
  unzip: protectedProcedure
    .input(z.object({
      path:    z.string(),
      destDir: z.string(),
    }))
    .mutation(async ({ ctx, input }) => {
      const src     = normalize(input.path)
      const destDir = normalize(input.destDir)
      const allowedRoot    = await checkPathPerm(ctx, src,     'canRead')
      const dstAllowedRoot = await checkPathPerm(ctx, destDir, 'canWrite')
      const linuxUser = await getLinuxUser(ctx)
      const jobId = await publishJob(
        'fs.unzip',
        { linuxUsername: linuxUser ?? '', src, dstDir: destDir, allowedRoot: allowedRoot ?? '', dstAllowedRoot: dstAllowedRoot ?? '' },
        ctx.user.userId,
        { src, dst: destDir },
      )
      return { jobId }
    }),

  // ── search (sync): recursive filename search within a place ─────────────────
  search: protectedProcedure
    .input(z.object({
      placeId: z.string(),
      query:   z.string().min(1).max(100).trim(),
    }))
    .query(async ({ ctx, input }) => {
      const linuxUser = await getLinuxUser(ctx)
      const place = await ctx.prisma.place.findUnique({ where: { id: input.placeId } })
      if (!place) throw new TRPCError({ code: 'NOT_FOUND', message: 'Place not found' })
      const allowedRoot = await checkPathPerm(ctx, place.path, 'canRead')
      try {
        const results = await requestSync<Array<{ path: string; name: string; isDir: boolean; size: number }>>(
          'root.fs.search',
          { path: place.path, query: input.query, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '' },
          15_000,
        )
        return results.map(r => ({
          ...r,
          relativePath: r.path.startsWith(place.path + '/') ? r.path.slice(place.path.length + 1) : r.path,
        }))
      } catch (e: any) {
        throw mapWorkerError(e)
      }
    }),

  // ── searchAll (sync): a name in every Place the user can read, for the
  // command palette. Short: a few results per Place, a time budget each.
  searchAll: protectedProcedure
    .input(z.object({ query: z.string().trim().min(2).max(100) }))
    .query(async ({ ctx, input }) => {
      const places: Array<{ id: string; name: string; path: string }> = ctx.user.isAdmin
        ? await ctx.prisma.place.findMany({ select: { id: true, name: true, path: true } })
        : await ctx.prisma.place.findMany({ where: { id: { in: await accessiblePlaceIds(ctx) } }, select: { id: true, name: true, path: true } })
      const linuxUser = await getLinuxUser(ctx)
      const found: Found[] = []
      // Four Places at a time: the worker walks each one.
      for (let i = 0; i < places.length && i < 40; i += 4) {
        const batch = places.slice(i, i + 4)
        const replies = await Promise.all(batch.map(async place => {
          try {
            const allowedRoot = await checkPathPerm(ctx, place.path, 'canRead')
            const results = await requestSync<Array<{ path: string; name: string; isDir: boolean; size: number }>>(
              'root.fs.search',
              { path: place.path, query: input.query, linuxUsername: linuxUser ?? '', allowedRoot: allowedRoot ?? '', limit: 15, budgetMs: 1500 },
              5_000,
            )
            return results.map(r => ({ ...r, placeId: place.id, placeName: place.name }))
          } catch {
            return [] // an unreachable or forbidden Place adds nothing
          }
        }))
        found.push(...replies.flat())
      }
      return rankFound(input.query, found)
    }),

  // ── chmod (async, admin) ──────────────────────────────────────────────────────
  chmod: adminProcedure
    .input(z.object({ path: z.string(), mode: z.string().regex(/^[0-7]{3,4}$/) }))
    .mutation(async ({ ctx, input }) => {
      const jobId = await publishJob('fs.chmod', { path: normalize(input.path), mode: input.mode }, ctx.user.userId)
      return { jobId }
    }),

  // ── chown (async, admin) ──────────────────────────────────────────────────────
  chown: adminProcedure
    .input(z.object({ path: z.string(), owner: z.string().min(1), group: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const jobId = await publishJob('fs.chown', { path: normalize(input.path), owner: input.owner, group: input.group }, ctx.user.userId)
      return { jobId }
    }),
})
