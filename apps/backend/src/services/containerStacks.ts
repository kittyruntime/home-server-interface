import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { TRPCError } from '@trpc/server'
import { parseComposeYaml, STACK_NAME_RE, type AppInput } from '@app/compose'
import { scheduleProxySync } from './proxy-routes'
import { requestSync } from '../nats'

export const STACKS_DIR = process.env.HSI_CONTAINERS_DIR ?? '/opt/containers'

// Names end up as path segments under STACKS_DIR (compose.yaml ops, recursive
// delete), so reject traversal/absolute/dotted names at the service boundary:
// the router validates too, but the destructive primitives must not trust it.
function assertValidStackName(name: string): void {
  if (!STACK_NAME_RE.test(name)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid app name' })
}

export function stackFilePath(name: string): string {
  assertValidStackName(name)
  return path.join(STACKS_DIR, name, 'compose.yaml')
}

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex')
}

export interface StackSummary {
  name: string
  path: string
  hash: string
  app: AppInput | null
  services: string[]
  unknownFields: string[]
  rawYaml: string
  observed: Array<{ name: string; status: string }>
  status: string
  pendingApply: boolean
  drifted: boolean
}

// Last content written by this backend process, per stack name (drift = the
// file on disk no longer matches what HSI wrote last). In-memory on purpose:
// HSI-side cache of observed state, allowed by the architecture principle.
const lastWritten = new Map<string, string>()

export function markStackWritten(name: string, hash: string) { lastWritten.set(name, hash) }

export function stackStatus(observed: Array<{ status: string }>): string {
  if (!observed.length) return 'unknown'
  if (observed.some(c => c.status === 'running')) return 'running'
  return 'stopped'
}

export async function scanStacks(): Promise<Array<{ name: string; content: string; hash: string }>> {
  let entries: string[]
  try { entries = await readdir(STACKS_DIR) } catch { return [] }
  const out: Array<{ name: string; content: string; hash: string }> = []
  for (const name of entries.sort()) {
    if (name.startsWith('.')) continue
    try {
      const st = await stat(path.join(STACKS_DIR, name))
      if (!st.isDirectory()) continue
      const content = await readFile(stackFilePath(name), 'utf8')
      out.push({ name, content, hash: sha256(content) })
    } catch { /* no compose.yaml or unreadable - skip */ }
  }
  return out
}

type ObservedContainer = {
  name: string; image: string; status: string
  ports: Array<{ hostPort: number; containerPort: number; protocol: string }>
  labels: Record<string, string>
  volumes: Array<{ type: string; source: string; target: string }>
  networkNames: string[]
}

async function observedContainers(): Promise<ObservedContainer[]> {
  // Same root.container.listAll subject as dockerContainers(), which caches
  // for 5s; reuse that instead of firing an uncached request per call.
  // Degrades to empty when the worker/docker is unavailable.
  return (await dockerContainers()) as unknown as ObservedContainer[]
}

function observedForStack(all: ObservedContainer[], name: string, services: string[]): ObservedContainer[] {
  // Compose v2 lowercases the project name, so match case-insensitively for
  // legacy mixed-case stack dirs.
  const lower = name.toLowerCase()
  return all.filter(c =>
    c.labels['com.docker.compose.project'] === lower ||
    (c.labels['com.docker.compose.service'] && services.includes(c.labels['com.docker.compose.service'])) ||
    services.includes(c.name),
  )
}

export async function listStacks() {
  const [scanned, all] = await Promise.all([scanStacks(), observedContainers()])
  return scanned.map(s => stackView(s, all))
}

function stackView(s: { name: string; content: string; hash: string }, all: ObservedContainer[]) {
  const parsed = parseComposeYaml(s.content, s.name)
  const observed = observedForStack(all, s.name, parsed.services)
  const status = stackStatus(observed)
  const pendingApply = parsed.services.length > 0 &&
    !observed.some(c => c.labels['com.docker.compose.project'] === s.name.toLowerCase())
  const lw = lastWritten.get(s.name)
  return {
    name: s.name, path: path.dirname(stackFilePath(s.name)), hash: s.hash,
    app: parsed.app, services: parsed.services, unknownFields: parsed.unknownFields,
    rawYaml: s.content, observed, status,
    pendingApply, drifted: lw !== undefined && lw !== s.hash,
  }
}

/**
 * The state of one app read from Docker now, for a plan: unlike the lists,
 * an unreachable worker or Docker is an error, never "no container".
 */
export async function stackStatusNow(name: string): Promise<string> {
  const content = await readFile(stackFilePath(name), 'utf8')
  const all = await requestSync<ObservedContainer[]>('root.container.listAll', {}, 10_000)
  return stackStatus(observedForStack(all, name, parseComposeYaml(content).services))
}

// One app: reads its own compose file only, not every app's (it runs on each
// start, restart and pin). Same names as scanStacks: a directory entry that
// is not hidden.
export async function getStack(name: string) {
  const notFound = () => new TRPCError({ code: 'NOT_FOUND', message: 'App not found' })
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\')) throw notFound()
  let content: string
  try {
    content = await readFile(stackFilePath(name), 'utf8')
  } catch {
    throw notFound()
  }
  return stackView({ name, content, hash: sha256(content) }, await observedContainers())
}

export async function stackExists(name: string): Promise<boolean> {
  try { await stat(stackFilePath(name)); return true } catch { return false }
}

export async function writeStack(name: string, content: string): Promise<string> {
  assertValidStackName(name)
  const dir = path.join(STACKS_DIR, name)
  await mkdir(dir, { recursive: true })
  const hash = sha256(content)
  const tmp = path.join(dir, `.compose-${process.pid}-${Date.now()}.tmp`)
  await writeFile(tmp, content, 'utf8')
  await rename(tmp, stackFilePath(name))
  markStackWritten(name, hash)
  scheduleProxySync()
  return hash
}

// The compose file an app update replaced (#26), kept next to it for a rollback.
export function previousFilePath(name: string): string {
  return stackFilePath(name) + '.previous'
}

export async function readPreviousStack(name: string): Promise<string | null> {
  try { return await readFile(previousFilePath(name), 'utf8') } catch { return null }
}

export async function writePreviousStack(name: string, content: string): Promise<void> {
  const tmp = path.join(path.dirname(stackFilePath(name)), `.previous-${process.pid}-${Date.now()}.tmp`)
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, previousFilePath(name))
  } catch (e) {
    // A leftover would also end up in configuration backups.
    await rm(tmp, { force: true })
    throw e
  }
}

export async function removePreviousStack(name: string): Promise<void> {
  await rm(previousFilePath(name), { force: true })
}

export async function removeStackDir(name: string): Promise<void> {
  assertValidStackName(name)
  await rm(path.join(STACKS_DIR, name), { recursive: true, force: true })
  lastWritten.delete(name)
  scheduleProxySync()
}

export type DockerContainerLite = { name: string; status: string; ports?: Array<{ hostPort: number; protocol: string }> }
let dockerCache: { at: number; list: DockerContainerLite[] } | null = null
export async function dockerContainers(): Promise<DockerContainerLite[]> {
  if (dockerCache && Date.now() - dockerCache.at < 5_000) return dockerCache.list
  let list: DockerContainerLite[] = []
  try { list = await requestSync<DockerContainerLite[]>('root.container.listAll', {}, 10_000) } catch { /* worker/docker unavailable - treat as empty */ }
  dockerCache = { at: Date.now(), list }
  return list
}
