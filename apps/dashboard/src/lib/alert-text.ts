import { tr, type Params } from './tr.ts'

// Alerts and notifications are written by the server in English, once, for
// every way out (email, webhooks, the bell). The dashboard says the ones it
// knows in the interface's language; anything else shows as sent.

type Pattern = [key: string, pattern: RegExp, more?: (g: Record<string, string>) => Params]

const LABELS: Record<string, string> = {
  'CPU': 'cpu', 'Memory': 'memory', 'Traffic': 'network', 'Processor temperature': 'cpuTemp', 'Temperature': 'diskTemp', 'Disk usage': 'diskUsage',
}
const TASKS: Record<string, string> = {
  'short SMART test': 'smartShort', 'long SMART test': 'smartLong', 'RAID consistency check': 'raidCheck', 'scrub': 'zfsScrub', 'TRIM': 'trim',
}
const named = (group: string, map: Record<string, string>, text: string) => (map[text] ? tr(`alertText.${group}.${map[text]}`, text) : text)

const PATTERNS: Pattern[] = [
  ['thresholdFor', /^(?<label>[A-Za-z ]+): (?<value>[\d.]+ ?\S+) for (?<minutes>\d+) minutes \((?:warning|critical), threshold (?<limit>[^)]+)\)$/, g => ({ label: named('label', LABELS, g.label!) })],
  ['threshold', /^(?<label>[A-Za-z ]+): (?<value>[\d.]+ ?\S+) \((?:warning|critical), threshold (?<limit>[^)]+)\)$/, g => ({ label: named('label', LABELS, g.label!) })],
  ['raidDegraded', /^(?<active>\d+)\/(?<total>\d+) devices active \((?<state>[^)]*)\)$/],
  ['raidMismatch', /^consistency check found (?<n>\d+) mismatched sectors$/],
  ['poolState', /^ZFS pool (?<name>\S+) is (?<state>\S+)$/],
  ['poolErrors', /^(?<disk>.+) in (?<pool>\S+): (?<read>\d+) read, (?<write>\d+) write, (?<sum>\d+) checksum errors$/],
  ['scrubErrors', /^The last (?:\S+) of (?<name>\S+) found (?<n>\d+) errors$/],
  ['smartFailed', /^SMART status: failed$/],
  ['smartWarning', /^SMART status: warning$/],
  ['worker', /^The root worker does not answer: /],
  ['lvmInvalid', /^LVM snapshot (?<name>\S+) of (?<origin>\S+) is full and invalid/],
  ['lvmFull', /^LVM snapshot (?<name>\S+) of (?<origin>\S+) is (?<pct>\d+)% full/],
  ['maintenance', /^The (?<task>.+?) of (?<device>.+?) failed(?:: (?<why>.*))?$/, g => ({ task: named('task', TASKS, g.task!), ...(g.device === 'the disks' ? { device: tr('alertText.disks', 'the disks') } : {}), why: g.why ? tr('alertText.because', `: ${g.why}`, { why: g.why }) : '' })],
  ['replicationLate', /^The replication of (?<from>\S+) to (?<to>\S+) has not succeeded/],
  ['replicationFailed', /^The replication of (?<from>\S+) to (?<to>\S+) failed: (?<why>.*)$/],
  ['remoteMount', /^The remote share (?<share>.+) is not mounted on (?<path>.+): its server is unreachable or refused it$/],
  ['description', /^(?<path>\S+) differs from its description: (?<what>.*)$/],
  ['volumeGrown', /^The volume at (?<path>\S+) now has (?<size>.+)$/],
  ['volumeGrowFailed', /^Expanding the volume at (?<path>\S+) failed: (?<why>.*)$/],
  ['backupInterrupted', /^Backup "(?<name>.*)" was interrupted: (?<why>.*)$/],
  ['backupFailed', /^Backup "(?<name>.*)" failed: (?<why>.*)$/],
  ['repositoryFailed', /^Integrity check of "(?<name>.*)" failed: (?<why>.*)$/],
  ['backupEngine', /^The backup engine \(restic\) is not installed/],
  ['certExpired', /^The HTTPS certificate expired on (?<date>[\d-]+)/],
  ['certExpires', /^The HTTPS certificate expires in (?<n>\d+) days \((?<date>[\d-]+)\)/],
  ['certImported', /^The imported certificate cannot be loaded/],
  ['certLost', /^The HTTPS certificate cannot be loaded and no replacement/],
  ['updateFailed', /^Update to (?<to>\S+) failed, still running (?<from>\S+)$/],
  ['updateBroke', /^Update from (?<from>\S+) to (?<to>\S+) .* at step (?<step>\S+): (?<why>.*)$/],
  ['vmStarted', /^VM (?<name>\S+) started$/],
  ['vmStopped', /^VM (?<name>\S+) stopped$/],
  ['vmCrashed', /^VM (?<name>\S+) stopped unexpectedly$/],
  ['usbIn', /^USB drive (?<name>.+) plugged in$/],
  ['usbMounted', /^USB drive (?<name>.+) mounted on (?<path>.+)$/],
  ['usbOut', /^USB drive (?<name>.+) unplugged$/],
]

const APP_ISSUES: [string, RegExp][] = [
  ['appRestarting', /^(?<name>\S+) keeps restarting \(exit code (?<code>-?\d+)\)$/],
  ['appUnhealthy', /^(?<name>\S+) runs but fails its health check$/],
  ['appExited', /^(?<name>\S+) stopped with an error \(exit code (?<code>-?\d+)\)$/],
  ['appMemory', /^(?<name>\S+) was stopped: it ran out of memory$/],
  ['appStart', /^(?<name>\S+) could not start$/],
]

function appIssues(message: string): string | null {
  const parts = message.replace(/^\S+: /, '').split('; ')
  const said = parts.map(p => {
    for (const [key, re] of APP_ISSUES) {
      const m = re.exec(p)
      if (m) return tr(`alertText.${key}`, p, m.groups)
    }
    return null
  })
  return said.every(s => s !== null) ? said.join(', ') : null
}

export function alertText(message: string): string {
  const cleared = message.endsWith(' (cleared manually)')
  const body = cleared ? message.slice(0, -' (cleared manually)'.length) : message
  let text = body
  for (const [key, re, more] of PATTERNS) {
    const m = re.exec(body)
    if (!m) continue
    const g = (m.groups ?? {}) as Record<string, string>
    text = tr(`alertText.${key}`, body, { ...g, ...more?.(g) })
    break
  }
  if (text === body) text = appIssues(body) ?? body
  return cleared ? `${text} ${tr('alertText.cleared', '(cleared manually)')}` : text
}
