import { z } from 'zod'
import { prisma } from '@app/database'

// Limits an administrator sets on readings of the server (Settings > Alert
// thresholds). None by default: what counts as too much depends on the server.

export const METRICS = ['cpu', 'memory', 'network', 'cpuTemp', 'diskTemp', 'diskUsage'] as const
export type Metric = typeof METRICS[number]

type Spec = {
  /** The alert source; notification rules filter on it. */
  source: string
  unit: '%' | '°C' | 'MB/s'
  max: number
  /** Read every minute, so it can be asked to last. Others are read every five. */
  lasting: boolean
  label: string
}
export const SPEC: Record<Metric, Spec> = {
  cpu:       { source: 'system.cpu',                 unit: '%',    max: 100,     lasting: true,  label: 'CPU' },
  memory:    { source: 'system.memory',              unit: '%',    max: 100,     lasting: true,  label: 'Memory' },
  network:   { source: 'system.network',             unit: 'MB/s', max: 100_000, lasting: true,  label: 'Traffic' },
  cpuTemp:   { source: 'system.temperature',         unit: '°C',   max: 150,     lasting: true,  label: 'Processor temperature' },
  diskTemp:  { source: 'storage.temperature',        unit: '°C',   max: 150,     lasting: false, label: 'Temperature' },
  diskUsage: { source: 'storage.disk-usage',         unit: '%',    max: 100,     lasting: false, label: 'Disk usage' },
}
export const DURATIONS = [1, 5, 15, 30, 60] as const

export type Rule = { metric: Metric; warning: number | null; critical: number | null; minutes: number }

const zRule = z.object({
  metric: z.enum(METRICS),
  warning: z.number().positive().nullable(),
  critical: z.number().positive().nullable(),
  minutes: z.number().int().refine(n => (DURATIONS as readonly number[]).includes(n)),
}).superRefine((r, ctx) => {
  const bad = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (r.warning === null && r.critical === null) bad('Set a warning level, a critical level or both')
  if (Math.max(r.warning ?? 0, r.critical ?? 0) > SPEC[r.metric].max) bad(`At most ${SPEC[r.metric].max} ${SPEC[r.metric].unit}`)
  if (r.warning !== null && r.critical !== null && r.critical <= r.warning) bad('The critical level must be higher than the warning level')
})
/** The whole table: a metric left out has no alert. */
export const zRules = z.array(zRule).max(METRICS.length)
  .refine(rules => new Set(rules.map(r => r.metric)).size === rules.length, 'A metric is given twice')

export async function readRules(): Promise<Rule[]> {
  const rows = await prisma.metricThreshold.findMany()
  return METRICS.flatMap(metric => {
    const r = rows.find(x => x.metric === metric)
    return r ? [{ metric, warning: r.warning, critical: r.critical, minutes: r.minutes }] : []
  })
}

export async function saveRules(rules: Rule[]): Promise<void> {
  await prisma.$transaction([
    prisma.metricThreshold.deleteMany({ where: { metric: { in: [...METRICS] } } }),
    prisma.metricThreshold.createMany({ data: rules }),
  ])
}

export type Level = 'warning' | 'critical'

/**
 * The level readings call for. A limit counts once every reading reached it,
 * and stops counting once none does: a value that wavers around it raises one
 * alert, not ten.
 */
export function levelOf(values: number[], rule: Pick<Rule, 'warning' | 'critical'>, open: string | undefined): Level | null {
  const over = (limit: number | null, already: boolean) =>
    limit !== null && values.length > 0 && (already ? values.some(v => v >= limit) : values.every(v => v >= limit))
  if (over(rule.critical, open === 'critical')) return 'critical'
  if (over(rule.warning, open !== undefined)) return 'warning'
  return null
}

const show = (n: number, unit: string) => `${n >= 10 || Number.isInteger(n) ? Math.round(n) : n.toFixed(1)}${unit === '%' ? '%' : ` ${unit}`}`

export function thresholdMessage(rule: Rule, level: Level, value: number): string {
  const { label, unit, lasting } = SPEC[rule.metric]
  const during = lasting && rule.minutes > 1 ? ` for ${rule.minutes} minutes` : ''
  return `${label}: ${show(value, unit)}${during} (${level}, threshold ${show(rule[level]!, unit)})`
}
