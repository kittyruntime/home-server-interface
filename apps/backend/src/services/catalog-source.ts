import crypto from 'node:crypto'
import { rm, rmdir } from 'node:fs/promises'
import path from 'node:path'
import {
  CATALOG_SIGNING_PUBLIC_KEY, CATALOG_URL, DEV_CATALOG_KEY_FINGERPRINT, MIN_CATALOG_VERSION,
  parseCatalogIndex, type AppManifest, type AppWidget,
} from '@app/app-catalog'
import type { PrismaClient } from '@app/database'
import { log } from '../utils/log'

// The App Store's apps (#26) come from the network only: the signed index of
// the public catalog repository, and the catalogs an administrator added, in
// the same format. HSI ships no apps and keeps none on disk: an index lives in
// memory, fetched at start (again and again until it answers) and every 12
// hours. Only the newest version read is remembered: an older index never
// applies, even after a restart (replayed, it could bring back a removed app or
// an old image).

const MAX_INDEX_BYTES = 8 * 1024 * 1024
const MAX_SIGNATURE_BYTES = 1024
const MAX_REDIRECTS = 5
const REFRESH_EVERY_MS = 12 * 60 * 60 * 1000
/** Waits before asking again while the public catalog has not answered yet. */
const RETRY_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000]
export const MAX_CATALOGS = 10

/** A catalog beside the public one. `publicKey` is empty when it is not signed. */
export interface ExternalCatalog { id: string; name: string; url: string; publicKey: string }

export interface CatalogState {
  apps: AppManifest[]
  /** Ready-made dashboard widgets of the apps, by app id. */
  widgets: Record<string, AppWidget[]>
  source: 'none' | 'online'
  version: number
  generatedAt: string | null
  checkedAt: string | null
  /** Why the last check did not apply an index (none when it did, or found nothing newer). */
  error: string | null
  skipped: { id: string; reason: string }[]
}

const EMPTY: CatalogState = {
  apps: [], widgets: {}, source: 'none', version: MIN_CATALOG_VERSION,
  generatedAt: null, checkedAt: null, error: null, skipped: [],
}

// The public catalog under '', the others under their id.
const PUBLIC = ''
const states = new Map<string, CatalogState>()
let externals: ExternalCatalog[] = []
/** The newest version read of each catalog, kept in the database. */
const newest = new Map<string, number>()
let db: PrismaClient | null = null
const stateOf = (id: string): CatalogState => states.get(id) ?? EMPTY

// An app of another catalog carries the catalog's id: "team/wiki". The public
// catalog's ids have no slash, so nobody can pass for one of its apps.
const appId = (catalog: string, id: string) => (catalog ? `${catalog}/${id}` : id)

/** The apps of the public catalog, the only ones telemetry may name. */
export function publicCatalogApps(): AppManifest[] {
  return stateOf(PUBLIC).apps
}

/** The apps the App Store offers now, the public catalog's first. */
export function catalogApps(): AppManifest[] {
  return [...publicCatalogApps(), ...externals.flatMap(c => stateOf(c.id).apps.map(a => ({ ...a, id: appId(c.id, a.id) })))]
}

/** The name of the catalog an app comes from; null for the public one. */
export function catalogNameOf(id: string): string | null {
  const slash = id.indexOf('/')
  return slash < 0 ? null : externals.find(c => c.id === id.slice(0, slash))?.name ?? null
}

const summary = ({ widgets: _widgets, apps, ...rest }: CatalogState) => ({ ...rest, apps: apps.length })

export function catalogState(): Omit<CatalogState, 'apps' | 'widgets'> & { apps: number } {
  return summary(stateOf(PUBLIC))
}

export function externalCatalogs() {
  return externals.map(({ publicKey, ...c }) => ({ ...c, signed: publicKey !== '', ...summary(stateOf(c.id)) }))
}

/** The ready-made widgets of the catalogs' apps, with the port of the API. */
export function catalogWidgets(): Array<AppWidget & { appId: string; appName: string; port: number }> {
  const out: Array<AppWidget & { appId: string; appName: string; port: number }> = []
  for (const id of [PUBLIC, ...externals.map(c => c.id)]) {
    const { apps, widgets } = stateOf(id)
    for (const app of apps) {
      for (const w of widgets[app.id] ?? []) {
        const port = w.port ?? app.webUiPort ?? app.ports[0]?.container
        if (port) out.push({ ...w, appId: appId(id, app.id), appName: app.name, port })
      }
    }
  }
  return out
}

function fingerprint(pem: string): string {
  const der = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' })
  return crypto.createHash('sha256').update(der).digest('hex')
}

/** Whether this HSI may trust an online index at all: not with the development key. */
export function onlineCatalogTrusted(key = CATALOG_SIGNING_PUBLIC_KEY): boolean {
  return fingerprint(key) !== DEV_CATALOG_KEY_FINGERPRINT || process.env.HSI_ALLOW_DEV_CATALOG_KEY === '1'
}

/** Checks the raw ed25519 signature (base64) of the index bytes. */
export function verifyCatalog(body: Buffer, signatureB64: string, key = CATALOG_SIGNING_PUBLIC_KEY): boolean {
  const sig = Buffer.from(signatureB64.trim(), 'base64')
  if (sig.length !== 64) return false
  try { return crypto.verify(null, body, crypto.createPublicKey(key), sig) } catch { return false }
}

/**
 * Applies a signed index of the public catalog when it is newer than what is
 * in use. Returns why not otherwise, as a message for administrators.
 */
export function applyIndex(body: Buffer, signatureB64: string, hsiVersion: string, opts: { key?: string } = {}): string | null {
  if (!verifyCatalog(body, signatureB64, opts.key)) return 'the catalog signature does not match'
  return apply(PUBLIC, body, hsiVersion, MIN_CATALOG_VERSION)
}

function apply(id: string, body: Buffer, hsiVersion: string, oldest = 0): string | null {
  const index = parseCatalogIndex(body.toString('utf8'), hsiVersion)
  const state = stateOf(id)
  if (index.version < oldest) return 'the catalog is older than this HSI release accepts'
  if (index.version < (newest.get(id) ?? 0)) return 'the catalog is older than the one already read'
  if (state.source === 'online' && index.version <= state.version) return null // nothing newer: kept as is
  if (index.apps.length === 0) {
    const why = index.skipped[0]
    return `the catalog lists no app this HSI can install${why ? ` (${why.id}: ${why.reason})` : ''}`
  }
  states.set(id, {
    apps: index.apps, widgets: index.widgets, source: 'online', version: index.version, generatedAt: index.generatedAt,
    checkedAt: state.checkedAt, error: null, skipped: index.skipped,
  })
  return null
}

// Redirects are followed by hand, so that an unsigned catalog never sends one
// request outside HTTPS, and the body is counted as it arrives: a small
// compressed answer can hold a huge one.
async function fetchCapped(address: string, { httpsOnly = false, max = MAX_INDEX_BYTES } = {}): Promise<Buffer> {
  const signal = AbortSignal.timeout(30_000)
  let url = address
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (httpsOnly && !url.startsWith('https://')) throw new Error('the catalog is not signed and its address leads out of HTTPS')
    const res = await fetch(url, { redirect: 'manual', signal, headers: { 'user-agent': 'hsi-catalog' } })
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (location) {
      await res.body?.cancel()
      url = new URL(location, url).toString()
      continue
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`${address} answered ${res.status}`)
    }
    const chunks: Uint8Array[] = []
    let size = 0
    // Leaving the loop cancels the download.
    for await (const chunk of res.body ?? []) {
      size += chunk.length
      if (size > max) throw new Error('the catalog is too large')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
  throw new Error('the address of the catalog redirects too many times')
}

const fetchSignature = async (url: string) => (await fetchCapped(`${url}.sig`, { max: MAX_SIGNATURE_BYTES })).toString('utf8')

// "fetch failed" says nothing: the reason is in its cause.
const reason = (e: unknown) => {
  const cause = (e as { cause?: { code?: string; message?: string } }).cause
  return cause ? `the catalog cannot be reached (${cause.code ?? cause.message ?? 'network error'})` : (e as Error).message
}

/** Remembers the version in use, so that a restart does not accept an older one. */
async function rememberVersion(id: string): Promise<void> {
  const { source, version } = stateOf(id)
  if (source !== 'online' || version <= (newest.get(id) ?? 0)) return
  newest.set(id, version)
  await db?.catalogVersion.upsert({ where: { id }, create: { id, version: BigInt(version) }, update: { version: BigInt(version) } })
    .catch(err => log.error({ err, catalog: id || 'public' }, 'catalog: could not remember its version'))
}

/** One look at a catalog; what it holds now stays when this fails. */
async function refreshOne(id: string, read: () => Promise<string | null>): Promise<void> {
  const before = stateOf(id).version
  let error: string | null
  try { error = await read() } catch (e) { error = reason(e) }
  // Removed while it was being read.
  if (id !== PUBLIC && !externals.some(c => c.id === id)) { states.delete(id); return }
  const state = { ...stateOf(id), checkedAt: new Date().toISOString(), error }
  states.set(id, state)
  await rememberVersion(id)
  if (error) log.warn({ catalog: id || 'public', err: error }, 'catalog: online check failed, the current catalog stays')
  else if (state.version !== before) log.info({ catalog: id || 'public', version: state.version, apps: state.apps.length, skipped: state.skipped.length }, 'catalog: updated online')
}

/** The bytes of a catalog, checked against its key when it has one. */
async function readExternal(c: Pick<ExternalCatalog, 'url' | 'publicKey'>): Promise<Buffer> {
  if (!c.publicKey) return fetchCapped(c.url, { httpsOnly: true })
  const [body, sig] = await Promise.all([fetchCapped(c.url), fetchSignature(c.url)])
  if (!verifyCatalog(body, sig, c.publicKey)) throw new Error('the catalog signature does not match')
  return body
}

/** Fetches every catalog and applies those that are newer. */
export async function refreshCatalog(hsiVersion: string, url = CATALOG_URL): Promise<ReturnType<typeof catalogState>> {
  await Promise.all([
    refreshOne(PUBLIC, async () => {
      if (!onlineCatalogTrusted()) return 'online catalog updates are off: this HSI has no catalog signing key yet'
      const [body, sig] = await Promise.all([fetchCapped(url), fetchSignature(url)])
      return applyIndex(body, sig, hsiVersion)
    }),
    ...externals.map(c => refreshOne(c.id, async () => apply(c.id, await readExternal(c), hsiVersion))),
  ])
  return catalogState()
}

// ── Catalogs an administrator adds ───────────────────────────────────────────

/** The index behind what was typed: a GitHub repository, a folder, or the file itself. */
export function catalogUrl(typed: string): string {
  const u = new URL(typed.trim())
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('The address must start with https:// or http://')
  if (u.username || u.password) throw new Error('The address cannot carry a user name or a password')
  u.hash = ''
  const repo = u.hostname === 'github.com' ? /^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(u.pathname) : null
  if (repo) return `https://github.com/${repo[1]}/${repo[2]}/releases/latest/download/catalog.json`
  if (!u.pathname.endsWith('.json')) u.pathname = `${u.pathname.replace(/\/+$/, '')}/catalog.json`
  return u.toString()
}

/** A key as PEM, from PEM or from its base64 alone. */
export function catalogKey(typed: string): string {
  const text = typed.trim()
  if (!text) return ''
  try {
    const key = text.includes('BEGIN') ? crypto.createPublicKey(text) : crypto.createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('wrong type')
    return key.export({ type: 'spki', format: 'pem' }).toString()
  } catch { throw new Error('This is not an ed25519 public key') }
}

export function catalogSlug(name: string): string {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '')
}

// One at a time: two administrators adding the same name at once would each
// find it free, and the refused one would take the other's apps away.
let adding: Promise<unknown> = Promise.resolve()

/** Reads a new catalog before it is kept: one that cannot be read is refused, with why. */
export function addCatalog(prisma: PrismaClient, input: { name: string; url: string; publicKey: string }, hsiVersion: string): Promise<void> {
  const mine = adding.then(() => addOne(prisma, input, hsiVersion))
  adding = mine.catch(() => {})
  return mine
}

async function addOne(prisma: PrismaClient, input: { name: string; url: string; publicKey: string }, hsiVersion: string): Promise<void> {
  const c: ExternalCatalog = { id: catalogSlug(input.name), name: input.name.trim(), url: catalogUrl(input.url), publicKey: catalogKey(input.publicKey) }
  if (!c.id) throw new Error('The name needs a letter or a digit')
  if (!c.publicKey && !c.url.startsWith('https://')) throw new Error('A catalog read over plain HTTP must be signed: give its public key')
  if (c.url === CATALOG_URL) throw new Error('This is the public catalog, HSI already reads it')
  if (externals.some(x => x.id === c.id)) throw new Error('A catalog with this name already exists')
  if (externals.some(x => x.url === c.url)) throw new Error('This catalog is already there')
  if (externals.length >= MAX_CATALOGS) throw new Error(`At most ${MAX_CATALOGS} catalogs`)
  let body: Buffer
  try { body = await readExternal(c) } catch (e) { throw new Error(reason(e), { cause: e }) }
  const why = apply(c.id, body, hsiVersion)
  if (why) throw new Error(why)
  try {
    await prisma.catalogSource.create({ data: c })
  } catch (e) {
    states.delete(c.id)
    throw e
  }
  states.set(c.id, { ...stateOf(c.id), checkedAt: new Date().toISOString() })
  externals = [...externals, c]
  db = prisma
  await rememberVersion(c.id)
}

/** Its installed apps stay; they only stop getting updates from it. */
export async function removeCatalog(prisma: PrismaClient, id: string): Promise<void> {
  await prisma.catalogSource.deleteMany({ where: { id } })
  await prisma.catalogVersion.deleteMany({ where: { id } })
  externals = externals.filter(c => c.id !== id)
  states.delete(id)
  newest.delete(id)
}

export async function loadCatalogSources(prisma: PrismaClient): Promise<void> {
  db = prisma
  for (const v of await prisma.catalogVersion.findMany()) newest.set(v.id, Number(v.version))
  externals = (await prisma.catalogSource.findMany({ orderBy: { createdAt: 'asc' } })).map(({ id, name, url, publicKey }) => ({ id, name, url, publicKey }))
}

/** Earlier releases kept the public catalog on disk: it goes. */
async function removeKeptCatalog(): Promise<void> {
  const dir = '/var/lib/hsi/catalog'
  for (const name of ['catalog.json', 'catalog.json.sig']) await rm(path.join(dir, name), { force: true }).catch(() => {})
  await rmdir(dir).catch(() => {})
}

export function startCatalogRefresh(prisma: PrismaClient, hsiVersion: () => string): void {
  void removeKeptCatalog()
  const refresh = () => refreshCatalog(hsiVersion()).catch(err => log.error({ err }, 'catalog: the check failed'))
  // At boot the network may come after HSI: asked again until it answers.
  const first = async (attempt: number) => {
    await refresh()
    if (catalogState().source === 'none') setTimeout(() => { void first(attempt + 1) }, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]).unref()
  }
  void loadCatalogSources(prisma).catch(err => log.error({ err }, 'catalog: could not read the added catalogs')).then(() => first(0))
  setInterval(() => { void refresh() }, REFRESH_EVERY_MS).unref()
}

/** Tests only: back to no catalog. */
export function resetCatalogForTests(): void {
  states.clear()
  newest.clear()
  db = null
  externals = []
}
