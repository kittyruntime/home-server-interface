import * as os from 'os'
import * as fs from 'fs'
import { prisma } from '@app/database'
import { log } from '../utils/log'

let cpuPrev: { idle: number; total: number }[] | null = null

function sampleCpu(): number {
  const cpus = os.cpus()
  const current = cpus.map(c => {
    const vals = Object.values(c.times)
    const total = vals.reduce((a, b) => a + b, 0)
    return { idle: c.times.idle, total }
  })
  if (!cpuPrev) { cpuPrev = current; return 0 }
  let idleDelta = 0, totalDelta = 0
  for (let i = 0; i < current.length; i++) {
    idleDelta  += current[i]!.idle  - (cpuPrev[i]?.idle  ?? 0)
    totalDelta += current[i]!.total - (cpuPrev[i]?.total ?? 0)
  }
  cpuPrev = current
  return totalDelta > 0 ? Math.round((1 - idleDelta / totalDelta) * 100) : 0
}

function parseNetDev(): Record<string, { rx: number; tx: number }> {
  try {
    const content = fs.readFileSync('/proc/net/dev', 'utf8')
    const result: Record<string, { rx: number; tx: number }> = {}
    for (const line of content.split('\n').slice(2)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const [iface, rest] = trimmed.split(':')
      if (!iface || !rest) continue
      const cols = rest.trim().split(/\s+/)
      result[iface.trim()] = {
        rx: parseInt(cols[0] ?? '0', 10),
        tx: parseInt(cols[8] ?? '0', 10),
      }
    }
    return result
  } catch {
    return {}
  }
}

/** One reading of the server, as the alert limits see it. */
export type LiveSample = { at: number; cpu: number; memory: number; ports: Array<{ name: string; bps: number }> }

// Virtual ports (bridges, containers, VPNs) carry again what a real one
// already counted; only a server without any real port (a container) keeps them.
function realPorts(names: string[]): string[] {
  const real = names.filter(n => fs.existsSync(`/sys/class/net/${n}/device`))
  return real.length ? real : names
}

let prevPorts: { data: Record<string, { rx: number; tx: number }>; ts: number } | null = null
function samplePorts(): LiveSample['ports'] {
  const now = Date.now(), data = parseNetDev()
  const was = prevPorts
  prevPorts = { data, ts: now }
  const dt = was ? (now - was.ts) / 1000 : 0
  if (!was || dt <= 0) return []
  return realPorts(Object.keys(data).filter(n => n !== 'lo')).flatMap(name => {
    const a = was.data[name], b = data[name]!
    // The busier direction: a link is full when either is.
    return a ? [{ name, bps: Math.max(0, b.rx - a.rx, b.tx - a.tx) / dt }] : []
  })
}

let prevNet: { data: Record<string, { rx: number; tx: number }>; ts: number } | null = null

function sampleNet(): { rx: number; tx: number } {
  const now = Date.now()
  const current = parseNetDev()

  if (!prevNet || Object.keys(prevNet.data).length === 0) {
    prevNet = { data: current, ts: now }
    return { rx: 0, tx: 0 }
  }

  const dt = (now - prevNet.ts) / 1000
  if (dt <= 0) return { rx: 0, tx: 0 }

  let rxDelta = 0, txDelta = 0
  for (const [iface, vals] of Object.entries(current)) {
    if (iface === 'lo') continue
    const prev = prevNet.data[iface]
    if (!prev) continue
    rxDelta += Math.max(0, vals.rx - prev.rx)
    txDelta += Math.max(0, vals.tx - prev.tx)
  }

  prevNet = { data: current, ts: now }
  return {
    rx: Math.round(rxDelta / dt),
    tx: Math.round(txDelta / dt),
  }
}

export function startMetricsSampler(onSample: (s: LiveSample) => void = () => {}): void {
  // warm up CPU and net counters
  sampleCpu()
  sampleNet()
  samplePorts()

  setInterval(async () => {
    try {
      const cpu  = sampleCpu()
      const mem  = os.totalmem()
      const free = os.freemem()
      const net  = sampleNet()
      onSample({ at: Date.now(), cpu, memory: ((mem - free) / mem) * 100, ports: samplePorts() })
      await prisma.metricSnapshot.create({
        data: {
          cpuPct:   cpu,
          // RAM/net are byte counts that exceed a 32-bit INT on any machine
          // with >2 GB RAM, so these columns are BigInt (see metric.prisma).
          ramUsed:  BigInt(Math.round(mem - free)),
          ramTotal: BigInt(Math.round(mem)),
          netRxBps: BigInt(Math.round(net.rx)),
          netTxBps: BigInt(Math.round(net.tx)),
          uptime:   Math.floor(os.uptime()),
        },
      })
      // purge snapshots older than 30 days
      await prisma.metricSnapshot.deleteMany({
        where: { timestamp: { lt: new Date(Date.now() - 30 * 24 * 3600 * 1000) } },
      })
    } catch (e) {
      // non-fatal: sampler errors must not crash the server
      log.error({ err: e }, 'metrics-sampler failed')
    }
  }, 60_000)
}
