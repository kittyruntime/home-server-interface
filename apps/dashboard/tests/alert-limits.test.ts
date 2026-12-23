import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fmtReading, levelNow, METRICS, problemOf, toLimits, toRows } from '../src/lib/alert-limits.ts'

test('nothing is set by default, and a row turned on starts from sound levels', () => {
  const rows = toRows([])
  assert.equal(rows.length, METRICS.length)
  assert.deepEqual(toLimits(rows), [])
  for (const r of rows) assert.equal(problemOf({ ...r, on: true }), null, r.metric)
})

test('limits survive the table, an empty level included', () => {
  const limits = [{ metric: 'cpu' as const, warning: null, critical: 95, minutes: 30 }]
  assert.deepEqual(toLimits(toRows(limits)), limits)
})

test('what is wrong in a row', () => {
  const row = { metric: 'cpu' as const, on: true, warning: 80, critical: 90, minutes: 5 }
  assert.equal(problemOf(row), null)
  assert.equal(problemOf({ ...row, warning: '', critical: '' }), 'empty')
  assert.equal(problemOf({ ...row, critical: 101 }), 'range')
  assert.equal(problemOf({ ...row, warning: 0 }), 'range')
  assert.equal(problemOf({ ...row, critical: 80 }), 'order')
  assert.equal(problemOf({ ...row, on: false, critical: 101 }), null)
})

test('a reading against its row', () => {
  const row = { metric: 'network' as const, on: true, warning: 50, critical: '' as const, minutes: 5 }
  assert.deepEqual([levelNow(60, row), levelNow(40, row), levelNow(undefined, row), levelNow(60, { ...row, on: false }), levelNow(99, { ...row, critical: 90 })], ['warning', null, null, null, 'critical'])
  assert.deepEqual([fmtReading(3.14159, 'network'), fmtReading(118.6, 'network'), fmtReading(43.5, 'cpuTemp')], ['3.1 MB/s', '119 MB/s', '44 °C'])
})
