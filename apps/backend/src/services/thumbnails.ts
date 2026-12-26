import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { requestSync, requestThumb } from '../worker'
import { log } from '../utils/log'

// Thumbnails for the file manager. The worker makes them as the user asking;
// they are kept here, under a name drawn from the path and the version of
// the file: a changed file gets a new one, and the old one is swept.

export const THUMB_SIZES = [256, 512, 2048] as const
export type ThumbSize = typeof THUMB_SIZES[number]
export interface Thumb { data: Buffer; duration: number }
/** `version`: of the file it was made from. */
export interface MadeThumb extends Thumb { version: string }
export interface ThumbRequest { path: string; size: ThumbSize; linuxUsername: string; allowedRoot: string }

const DIR = process.env.INSTALL_DIR ? path.join(process.env.INSTALL_DIR, 'data', 'thumbnails') : path.resolve('data', 'thumbnails')
const MAX_BYTES = 1024 ** 3
const DAY = 86_400_000

export interface ThumbDeps {
  dir: string
  /** Opens the file as the user: a stat works on a file whose content is refused. */
  readable(r: ThumbRequest): Promise<{ type: string; size: number | null; mtime: string; version: string }>
  make(r: ThumbRequest): Promise<MadeThumb>
}
const defaults: ThumbDeps = {
  dir: DIR,
  readable: r => requestSync('root.fs.readable', { path: r.path, linuxUsername: r.linuxUsername, allowedRoot: r.allowedRoot }),
  make: r => requestThumb(r),
}

// The same picture asked for twice at once is made once.
const pending = new Map<string, Promise<Thumb>>()

// A file here is the duration (8 bytes), then the JPEG; no JPEG when the file
// has no picture to show, so it is not tried again at every visit.
const pack = (t: Thumb) => { const head = Buffer.alloc(8); head.writeDoubleBE(t.duration); return Buffer.concat([head, t.data]) }
const unpack = (b: Buffer): Thumb => ({ duration: b.readDoubleBE(0), data: b.subarray(8) })

export async function thumbnail(r: ThumbRequest, deps: ThumbDeps = defaults): Promise<Thumb> {
  // Opened as the user on every request: a kept thumbnail, or one being made
  // for someone else, is only for who may read the file now.
  const s = await deps.readable(r)
  if (s.type !== 'file') return { data: Buffer.alloc(0), duration: 0 }
  const key = createHash('sha256').update([r.path, s.version, s.mtime, s.size ?? 0, r.size].join('\0')).digest('hex')
  const file = path.join(deps.dir, key.slice(0, 2), key)
  try {
    const kept = await readFile(file)
    if (kept.length >= 8) {
      const { mtimeMs } = await stat(file)
      // Its date tells when it last served: the sweep takes the oldest.
      if (Date.now() - mtimeMs > DAY) void utimes(file, new Date(), new Date()).catch(() => {})
      return unpack(kept)
    }
  } catch { /* not made yet */ }
  const running = pending.get(key)
  if (running) return running
  const made = (async () => {
    const { version, ...thumb } = await deps.make(r)
    // Replaced since it was looked at: what was drawn may be private to the one
    // asking, and must neither be kept nor shared under the name of the first.
    if (version !== s.version) throw Object.assign(new Error('the file changed meanwhile'), { code: 'EAGAIN' })
    try {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.${randomUUID()}`
      await writeFile(tmp, pack(thumb), { mode: 0o600 })
      await rename(tmp, file)
    } catch (err) {
      log.warn({ err }, 'thumbnails: could not keep one')
    }
    return thumb
  })().finally(() => { pending.delete(key) })
  pending.set(key, made)
  return made
}

/** Removes the thumbnails unused for longest until they fit in `max`, with some room. */
export async function sweepThumbnails(dir = DIR, max = MAX_BYTES): Promise<number> {
  const files: { file: string; size: number; used: number }[] = []
  for (const sub of await readdir(dir).catch(() => [])) {
    for (const name of await readdir(path.join(dir, sub)).catch(() => [])) {
      const file = path.join(dir, sub, name)
      const s = await stat(file).catch(() => null)
      if (s?.isFile()) files.push({ file, size: s.size, used: s.mtimeMs })
    }
  }
  let total = files.reduce((sum, f) => sum + f.size, 0)
  if (total <= max) return 0
  let removed = 0
  for (const f of files.sort((a, b) => a.used - b.used)) {
    if (total <= max * 0.8) break
    await rm(f.file, { force: true })
    total -= f.size
    removed++
  }
  return removed
}

export function startThumbSweep() {
  const run = () => { void sweepThumbnails().catch(err => log.warn({ err }, 'thumbnails: sweep failed')) }
  setTimeout(run, 10 * 60_000).unref()
  setInterval(run, DAY).unref()
}
