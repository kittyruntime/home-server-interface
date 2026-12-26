import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { TRPCError } from '@trpc/server'
import { composeProjectName, parseComposeYaml, STACK_NAME_RE, type AppInput } from '@app/compose'
import { scheduleProxySync } from './proxy-routes'
import { requestSync } from '../worker'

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
  issues: StackIssue[]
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
  // A container between two crashes counts as running: Docker is about to
  // start it again, so an update or a missing volume must still act on it.
  if (observed.some(c => c.status === 'running' || c.status === 'restarting')) return 'running'
  return 'stopped'
}

export type StackIssue = { container: string; kind: 'restarting' | 'unhealthy' | 'exited' | 'memory' | 'start'; exitCode: number }

// Docker restarts it whatever its exit code, unless someone stopped it.
const KEPT_UP = ['always', 'unless-stopped']
// 128 + signal: ended by Ctrl+C, a kill or a stop, not by an error of its own.
const SIGNALS = [130, 137, 143]
const LOOP_RESTARTS = 3
const LOOP_WINDOW_MS = 10 * 60_000

/** What is wrong with an app's containers, in a state Docker calls "running" or "exited" alike. */
export function stackIssues(observed: Array<Partial<ObservedContainer> & { name: string; status: string }>, now = Date.now()): StackIssue[] {
  const out: StackIssue[] = []
  for (const c of observed) {
    const exitCode = c.exitCode ?? 0
    const add = (kind: StackIssue['kind']) => out.push({ container: c.name, kind, exitCode })
    // A loop looks like a running container most of the time: the restarts
    // Docker counted, with a start that is still recent, give it away.
    const looping = (c.restartCount ?? 0) >= LOOP_RESTARTS && now - Date.parse(c.startedAt ?? '') < LOOP_WINDOW_MS
    if (c.status === 'restarting' || (c.status === 'running' && looping)) add('restarting')
    else if (c.status === 'running' && c.health === 'unhealthy') add('unhealthy')
    else if (c.status === 'exited' || c.status === 'dead' || c.status === 'created') {
      if (c.startError) add('start')
      else if (c.status === 'created' || KEPT_UP.includes(c.restartPolicy ?? '')) continue // stopped on purpose, or not started yet
      else if (c.oomKilled) add('memory')
      else if (exitCode !== 0 && !SIGNALS.includes(exitCode)) add('exited')
    }
  }
  return out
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
  // Absent from a root worker of an older release.
  health?: string; exitCode?: number; oomKilled?: boolean; startError?: string
  restartCount?: number; restartPolicy?: string; startedAt?: string
}

async function observedContainers(): Promise<ObservedContainer[]> {
  // Same root.container.listAll subject as dockerContainers(), which caches
  // for 5s; reuse that instead of firing an uncached request per call.
  // Degrades to empty when the worker/docker is unavailable.
  return (await dockerContainers()) as unknown as ObservedContainer[]
}

const PROJECT = 'com.docker.compose.project'
type StackFile = { name: string; content: string }

/**
 * The containers of one app: those Compose made for its project. A container
 * started without Compose, then imported, keeps its name until the app is
 * applied. The name of a service says nothing: many apps have a `db`.
 */
export function observedForStack<T extends { name: string; labels: Record<string, string> }>(all: T[], stack: StackFile): T[] {
  const project = composeProjectName(stack.content, stack.name)
  const own = all.filter(c => c.labels[PROJECT] === project)
  if (own.length) return own.filter(c => c.labels['com.docker.compose.oneoff'] !== 'True')
  return all.filter(c => c.name === stack.name && !fromStacksDir(c.labels))
}

/** Made from a compose file HSI manages, so never another app's container. */
function fromStacksDir(labels: Record<string, string>): boolean {
  return (labels['com.docker.compose.project.config_files'] ?? '').split(',').some(f => f.startsWith(STACKS_DIR + path.sep))
}

/** Every app with a problem, for the alerts. An unreachable Docker is an error, never "no problem". */
export async function stacksWithIssues(): Promise<Array<{ name: string; issues: StackIssue[] }>> {
  const all = await requestSync<ObservedContainer[]>('root.container.listAll', {}, 10_000)
  return (await scanStacks()).map(s => ({ name: s.name, issues: stackIssues(observedForStack(all, s)) }))
}

export type ContainerStats = { containers: Array<{ name: string; cpuPct: number; memory: number }>; memory: number }
let statsCache: { at: number; value: Promise<ContainerStats> } | null = null
/** What the running containers use. Docker measures for a second or two: every page open shares one reading. */
export function containerStats(): Promise<ContainerStats> {
  if (!statsCache || Date.now() - statsCache.at > 4_000) {
    const value = requestSync<ContainerStats>('root.container.stats', {}, 20_000)
    value.catch(() => { statsCache = null })
    statsCache = { at: Date.now(), value }
  }
  return statsCache.value
}

export async function listStacks() {
  const [scanned, all] = await Promise.all([scanStacks(), observedContainers()])
  return scanned.map(s => stackView(s, all))
}

function stackView(s: { name: string; content: string; hash: string }, all: ObservedContainer[]) {
  const parsed = parseComposeYaml(s.content, s.name)
  const observed = observedForStack(all, s)
  const status = stackStatus(observed)
  const project = composeProjectName(s.content, s.name)
  const pendingApply = parsed.services.length > 0 && !observed.some(c => c.labels[PROJECT] === project)
  const lw = lastWritten.get(s.name)
  return {
    name: s.name, path: path.dirname(stackFilePath(s.name)), hash: s.hash,
    app: parsed.app, services: parsed.services, unknownFields: parsed.unknownFields,
    rawYaml: s.content, observed, status, issues: stackIssues(observed),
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
  return stackStatus(observedForStack(all, { name, content }))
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
