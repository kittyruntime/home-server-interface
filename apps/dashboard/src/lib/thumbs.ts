import { onScopeDispose, shallowRef, watch, type ShallowRef } from 'vue'
import { hasThumb } from './file-category'

// Thumbnails, fetched with the session in a header (never in an address) and
// handed to <img> as local URLs. A few at a time, the latest asked first: what
// is on screen comes before what was scrolled past.

export type ThumbSize = 256 | 512 | 2048
export interface Thumb { url: string | null; duration: number }

const BASE_URL = import.meta.env?.VITE_API_URL ? import.meta.env.VITE_API_URL.replace(/\/trpc$/, '') : ''
const AT_ONCE = 6
const KEPT = 800

interface Job { key: string; url: string; users: number; controller: AbortController; done: Promise<Thumb | null>; start: () => void }
const kept = new Map<string, Thumb>()
const jobs = new Map<string, Job>()
const waiting: Job[] = []
let running = 0

function keep(key: string, thumb: Thumb) {
  kept.set(key, thumb)
  // A Map lists its keys oldest first. A large one is not kept long.
  for (const [k, t] of kept) {
    if (kept.size <= KEPT) break
    kept.delete(k)
    if (t.url) URL.revokeObjectURL(t.url)
  }
}

/** A kept one, which counts as just used. */
function recall(key: string): Thumb | null {
  const t = kept.get(key)
  if (!t) return null
  kept.delete(key)
  kept.set(key, t)
  return t
}

async function fetchThumb(job: Job): Promise<Thumb | null> {
  const token = localStorage.getItem('token')
  const res = await fetch(job.url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: job.controller.signal })
  const duration = Number(res.headers.get('X-Duration')) || 0
  if (res.status === 204) return { url: null, duration }
  if (!res.ok) return null
  return { url: URL.createObjectURL(await res.blob()), duration }
}

function next() {
  while (running < AT_ONCE && waiting.length) {
    running++
    waiting.pop()!.start()
  }
}

function request(key: string, url: string): Job {
  const known = jobs.get(key)
  if (known) { known.users++; return known }
  let settle!: (t: Thumb | null) => void
  const job: Job = {
    key, url, users: 1, controller: new AbortController(), done: new Promise(resolve => { settle = resolve }),
    start: () => {
      fetchThumb(job).catch(() => null).then(thumb => {
        if (thumb) keep(key, thumb)
        jobs.delete(key)
        running--
        settle(thumb)
        next()
      })
    },
  }
  jobs.set(key, job)
  waiting.push(job)
  // The next frame: a row scrolled past in between is dropped before it starts.
  setTimeout(next, 60)
  return job
}

function release(job: Job) {
  if (--job.users > 0) return
  const i = waiting.indexOf(job)
  if (i >= 0) { waiting.splice(i, 1); jobs.delete(job.key) } else job.controller.abort()
}

export interface ThumbTarget { path: string; name: string; mtime?: string; size?: number | null }

export function thumbUrl(t: ThumbTarget, size: ThumbSize): string {
  return `${BASE_URL}/files/thumb?${new URLSearchParams({ path: t.path, size: String(size), v: `${t.mtime ?? ''}-${t.size ?? ''}` })}`
}

/** The thumbnail of a file, following what it is given; null until there, or when there is none. */
export function useThumb(target: () => ThumbTarget | null, size: () => ThumbSize): { thumb: ShallowRef<Thumb | null>; loading: ShallowRef<boolean> } {
  const thumb = shallowRef<Thumb | null>(null)
  const loading = shallowRef(false)
  let job: Job | null = null
  const drop = () => { if (job) release(job); job = null }
  watch(() => { const t = target(); return t && hasThumb(t.name) ? thumbUrl(t, size()) : null }, url => {
    drop()
    thumb.value = url ? recall(url) : null
    loading.value = !!url && !thumb.value
    if (!url || thumb.value) return
    const mine = job = request(url, url)
    void mine.done.then(t => {
      if (job !== mine) return
      job = null
      thumb.value = t
      loading.value = false
    })
  }, { immediate: true })
  onScopeDispose(drop)
  return { thumb, loading }
}

/** Fetches one ahead of its use (the next photo of the viewer). */
export function warmThumb(target: ThumbTarget, size: ThumbSize) {
  if (!hasThumb(target.name)) return
  const url = thumbUrl(target, size)
  if (!kept.has(url)) void request(url, url)
}
