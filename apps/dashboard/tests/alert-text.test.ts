import { test } from 'node:test'
import assert from 'node:assert/strict'
import fr from '../src/i18n/locales/fr.ts'
import { alertText } from '../src/lib/alert-text.ts'
import { setTranslator, type Params } from '../src/lib/tr.ts'

const A = fr.alertText
const fill = (text: string, params: Params = {}) => text.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))
const why = (reason: string) => fill(A.because, { why: reason })

// Messages as the server writes them, and what is left of them in French.
const MESSAGES: [string, string][] = [
  ['CPU: 97% for 15 minutes (critical, threshold 95%)', fill(A.thresholdFor, { label: A.label.cpu, value: '97%', minutes: 15, limit: '95%' })],
  ['Traffic: 118 MB/s for 5 minutes (warning, threshold 100 MB/s)', fill(A.thresholdFor, { label: A.label.network, value: '118 MB/s', minutes: 5, limit: '100 MB/s' })],
  ['Temperature: 51 °C (warning, threshold 50 °C)', fill(A.threshold, { label: A.label.diskTemp, value: '51 °C', limit: '50 °C' })],
  ['Disk usage: 84.2% (warning, threshold 80%)', fill(A.threshold, { label: A.label.diskUsage, value: '84.2%', limit: '80%' })],
  ['1/2 devices active (degraded)', fill(A.raidDegraded, { active: 1, total: 2, state: 'degraded' })],
  ['sdb in tank: 1 read, 2 write, 3 checksum errors', fill(A.poolErrors, { disk: 'sdb', pool: 'tank', read: 1, write: 2, sum: 3 })],
  ['The long SMART test of sda failed: read failure', fill(A.maintenance, { task: A.task.smartLong, device: 'sda', why: why('read failure') })],
  ['The TRIM of the disks failed', fill(A.maintenance, { task: A.task.trim, device: A.disks })],
  ['shop: shop-web runs but fails its health check; shop-db keeps restarting (exit code 1)',
    `${fill(A.appUnhealthy, { name: 'shop-web' })}, ${fill(A.appRestarting, { name: 'shop-db', code: 1 })}`],
  ['Backup "Photos" failed: disk full', fill(A.backupFailed, { name: 'Photos', why: 'disk full' })],
  ['VM apps stopped unexpectedly', fill(A.vmCrashed, { name: 'apps' })],
  ['VM apps stopped (cleared manually)', `${fill(A.vmStopped, { name: 'apps' })} ${A.cleared}`],
]

test('alerts are said in the interface language, unknown ones as sent', () => {
  setTranslator((key, english, params) => {
    const found = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], fr)
    return typeof found === 'string' ? fill(found, params) : english
  })
  try {
    for (const [english, french] of MESSAGES) {
      assert.equal(alertText(english), french)
      assert.notEqual(french, english)
    }
    assert.equal(alertText('My own rule: value is 12'), 'My own rule: value is 12')
  } finally { setTranslator((_key, english) => english) }
})
