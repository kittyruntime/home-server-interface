// The table of Settings > Alert thresholds: one row a metric, off unless an
// administrator turns it on.

export const METRICS = ['cpu', 'memory', 'cpuTemp', 'network', 'diskUsage', 'diskTemp'] as const
export type Metric = typeof METRICS[number]
export type Limit = { metric: Metric; warning: number | null; critical: number | null; minutes: number }
/** An emptied field is '' until it is typed in again. */
export type LimitRow = { metric: Metric; on: boolean; warning: number | ''; critical: number | ''; minutes: number }

export const UNIT: Record<Metric, string> = { cpu: '%', memory: '%', cpuTemp: '°C', network: 'MB/s', diskUsage: '%', diskTemp: '°C' }
const MAX: Record<string, number> = { '%': 100, '°C': 150, 'MB/s': 100_000 }
export const DURATIONS = [1, 5, 15, 30, 60]
/** Read every five minutes: nothing to wait for. */
export const lasts = (m: Metric) => m !== 'diskUsage' && m !== 'diskTemp'

// What a row starts from when it is turned on: a place to begin, to adjust
// with the current reading beside it.
const START: Record<Metric, { warning: number; critical: number | ''; minutes: number }> = {
  cpu: { warning: 85, critical: 95, minutes: 15 },
  memory: { warning: 85, critical: 95, minutes: 15 },
  cpuTemp: { warning: 80, critical: 90, minutes: 5 },
  network: { warning: 100, critical: '', minutes: 15 },
  diskUsage: { warning: 80, critical: 90, minutes: 5 },
  diskTemp: { warning: 50, critical: 60, minutes: 5 },
}

export function toRows(limits: Limit[]): LimitRow[] {
  return METRICS.map(metric => {
    const l = limits.find(x => x.metric === metric)
    return l
      ? { metric, on: true, warning: l.warning ?? '', critical: l.critical ?? '', minutes: l.minutes }
      : { metric, on: false, ...START[metric] }
  })
}

export function toLimits(rows: LimitRow[]): Limit[] {
  const level = (v: number | '') => (v === '' ? null : v)
  return rows.filter(r => r.on).map(r => ({ metric: r.metric, warning: level(r.warning), critical: level(r.critical), minutes: r.minutes }))
}

export type LimitProblem = 'empty' | 'range' | 'order'
export function problemOf(r: LimitRow): LimitProblem | null {
  if (!r.on) return null
  const set = [r.warning, r.critical].filter((v): v is number => v !== '')
  if (!set.length) return 'empty'
  if (set.some(v => !(v > 0 && v <= MAX[UNIT[r.metric]]!))) return 'range'
  if (set.length === 2 && set[1]! <= set[0]!) return 'order'
  return null
}
export const maxOf = (m: Metric) => MAX[UNIT[m]]!

/** Where a reading stands against its row, for its color. */
export function levelNow(value: number | undefined, r: LimitRow): 'critical' | 'warning' | null {
  if (value === undefined || !r.on) return null
  if (r.critical !== '' && value >= r.critical) return 'critical'
  return r.warning !== '' && value >= r.warning ? 'warning' : null
}

export const fmtReading = (value: number, m: Metric) => {
  const n = UNIT[m] === 'MB/s' && value < 10 ? value.toFixed(1) : String(Math.round(value))
  return `${n} ${UNIT[m]}`
}
