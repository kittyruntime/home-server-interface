import { prisma } from '@app/database'
import { requestSync } from '../worker'
import { log } from '../utils/log'
import { reconcileSource, type CheckOutcome } from './alert-sampler'
import { readSensors, type Sensor } from './hw-sensors'
import type { LiveSample } from './metrics-sampler'
import { levelOf, METRICS, readRules, SPEC, thresholdMessage, type Metric, type Rule } from './metric-rules'

// Compares the readings of the server with the limits set on them. CPU, memory,
// traffic and the processor's temperature are read every minute, with the
// metrics; disks every five minutes, without waking one that sleeps.

export type Reading = { target: string; value: number }
type Point = Reading & { at: number }

const MINUTE = 60_000
const LONGEST = 62 * MINUTE
const CPU_CHIPS = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal']

/** The hottest sensor of the processor; null when the server shows none. */
export function processorTemp(sensors: Sensor[]): number | null {
  const temps = sensors.filter(s => s.kind === 'temp' && CPU_CHIPS.includes(s.chip)).map(s => s.value)
  return temps.length ? Math.max(...temps) : null
}

const MB = 1024 * 1024
export function readingsOf(s: LiveSample, temp: number | null): Partial<Record<Metric, Reading[]>> {
  return {
    cpu: [{ target: 'cpu', value: s.cpu }],
    memory: [{ target: 'memory', value: s.memory }],
    network: s.ports.map(p => ({ target: p.name, value: p.bps / MB })),
    ...(temp !== null ? { cpuTemp: [{ target: 'processor', value: temp }] } : {}),
  }
}

/** The last readings of each target, long enough to say how long a limit has been passed. */
export class History {
  private points = new Map<string, Point[]>()

  add(metric: Metric, readings: Reading[], at: number) {
    for (const r of readings) {
      const key = `${metric}:${r.target}`
      this.points.set(key, [...(this.points.get(key) ?? []).filter(p => at - p.at < LONGEST), { ...r, at }])
    }
  }

  /** One reading a minute over `minutes`; null when that long was not watched. */
  window(metric: Metric, target: string, minutes: number, now: number): number[] | null {
    const last = (this.points.get(`${metric}:${target}`) ?? []).slice(-minutes)
    if (last.length < minutes || now - last[0]!.at > (minutes + 1) * MINUTE) return null
    return last.map(p => p.value)
  }
}

/**
 * What a rule makes of the current readings, given the alerts already open.
 * `present`: every target the server has, read or not: one that gives no
 * reading (a disk asleep) keeps its alert, one that is gone takes it away.
 */
export function outcomeOf(rule: Rule, readings: Reading[], windowOf: (target: string) => number[] | null,
  open: Array<{ target: string; severity: string }>, present = readings.map(r => r.target)): CheckOutcome {
  const found: CheckOutcome['found'] = []
  const checked: string[] = []
  for (const r of readings) {
    const values = windowOf(r.target)
    if (!values) continue
    checked.push(r.target)
    const level = levelOf(values, rule, open.find(a => a.target === r.target)?.severity)
    if (level) found.push({ target: r.target, severity: level, message: thresholdMessage(rule, level, r.value) })
  }
  return { found, checked: [...checked, ...open.map(a => a.target).filter(t => !present.includes(t))] }
}

// One look at a time, saving included: reading the disks takes seconds, and one
// that began with a limit removed meanwhile would open its alert again for good.
let last: Promise<void> = Promise.resolve()
export function inTurn(run: () => Promise<void>): Promise<void> {
  last = last.then(run).catch(err => log.error({ err }, 'metric-watch: could not check the limits'))
  return last
}

const history = new History()
const latest: Partial<Record<Metric, Reading[]>> = {}

const openAlerts = (metric: Metric) => prisma.alert.findMany({ where: { source: SPEC[metric].source }, select: { target: true, severity: true } })

async function apply(rule: Rule, readings: Reading[], windowOf: (target: string) => number[] | null) {
  if (!readings.length) return
  await reconcileSource(SPEC[rule.metric].source, outcomeOf(rule, readings, windowOf, await openAlerts(rule.metric)))
}

/** Called with each sample of the metrics, every minute. */
export function onSample(s: LiveSample): Promise<void> {
  return inTurn(async () => {
    const now = readingsOf(s, processorTemp(readSensors()))
    for (const m of METRICS) if (now[m]) { latest[m] = now[m]; history.add(m, now[m]!, s.at) }
    for (const rule of await readRules()) {
      if (SPEC[rule.metric].lasting) await apply(rule, now[rule.metric] ?? [], t => history.window(rule.metric, t, rule.minutes, s.at))
    }
  })
}

type DiskReadings = { readings: Reading[]; present: string[] }

/** How full the file system of each place is, one path once. */
async function readDiskUsage(): Promise<DiskReadings> {
  const paths = [...new Set((await prisma.place.findMany({ select: { path: true } })).map(p => p.path))]
  const out: Reading[] = []
  for (const target of paths) {
    try {
      const u = await requestSync<{ total: number; free: number }>('root.fs.diskusage', { path: target, allowedRoot: '' }, 15_000)
      if (u.total > 0) out.push({ target, value: ((u.total - u.free) / u.total) * 100 })
    } catch { /* unreadable for now */ }
  }
  return { readings: out, present: paths }
}

async function readDiskTemps(): Promise<DiskReadings> {
  const { devices } = await requestSync<{ devices: Array<{ name: string; type: string }> }>('root.sys.blockdevices', {}, 15_000)
  const out: Reading[] = []
  const present = (devices ?? []).filter(d => d.type === 'disk').map(d => d.name)
  for (const device of present) {
    try {
      const smart = await requestSync<{ available: boolean; temperature?: number }>('root.sys.smart', { device, noWake: true }, 15_000)
      if (smart.available && smart.temperature) out.push({ target: device, value: smart.temperature })
    } catch { /* unreadable for now */ }
  }
  return { readings: out, present }
}

async function readDisks(metric: 'diskTemp' | 'diskUsage'): Promise<DiskReadings> {
  const now = await (metric === 'diskTemp' ? readDiskTemps() : readDiskUsage())
  latest[metric] = now.readings
  return now
}

async function checkDisks(): Promise<void> {
  for (const rule of await readRules()) {
    if (rule.metric !== 'diskTemp' && rule.metric !== 'diskUsage') continue
    const now = await readDisks(rule.metric).catch(() => null)
    if (!now) continue
    const value = new Map(now.readings.map(r => [r.target, r.value]))
    await reconcileSource(SPEC[rule.metric].source, outcomeOf(rule, now.readings, t => [value.get(t)!], await openAlerts(rule.metric), now.present))
  }
}

/** Closes the alerts of the limits that are no longer set. */
async function closeUnset(): Promise<void> {
  const set = new Set((await readRules()).map(r => r.metric))
  for (const m of METRICS) if (!set.has(m)) await reconcileSource(SPEC[m].source, { found: [], checked: [], authoritative: true })
}

/** After the table is saved: what it says holds at once. */
export function limitsChanged(): Promise<void> {
  void inTurn(closeUnset)
  return inTurn(checkDisks)
}

/** The highest reading of each metric now, for the table. Null: this server gives none. */
export async function currentReadings(): Promise<Record<Metric, Reading | null>> {
  await Promise.all((['diskTemp', 'diskUsage'] as const).map(m => readDisks(m).catch(() => null)))
  const top = (l: Reading[] = []) => l.reduce<Reading | null>((a, r) => (!a || r.value > a.value ? r : a), null)
  return Object.fromEntries(METRICS.map(m => [m, top(latest[m])])) as Record<Metric, Reading | null>
}

export function startMetricWatch(): void {
  void limitsChanged()
  setInterval(() => { void inTurn(checkDisks) }, 5 * MINUTE)
}
