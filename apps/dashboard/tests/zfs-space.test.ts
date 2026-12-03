import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spaceBreakdown } from '../src/components/storage/zfs-space.ts'

const GiB = 1024 ** 3

test('spaceBreakdown splits the used space in the order zfs counts it', () => {
  const b = spaceBreakdown({ dataset: 800 * GiB, snapshots: 300 * GiB, children: 100 * GiB, refReservation: 50 * GiB })
  assert.ok(b)
  assert.equal(b.total, 1250 * GiB)
  assert.deepEqual(b.parts.map(p => p.key), ['dataset', 'snapshots', 'children', 'refReservation'])
  assert.deepEqual(b.parts.map(p => p.pct), [64, 24, 8, 4])
})

test('spaceBreakdown leaves out what holds nothing', () => {
  const b = spaceBreakdown({ dataset: 10, snapshots: 0, children: 0, refReservation: 0 })
  assert.deepEqual(b?.parts.map(p => p.key), ['dataset'])
  assert.equal(b?.parts[0]!.pct, 100)
})

test('spaceBreakdown has nothing to show for an older worker or an empty dataset', () => {
  assert.equal(spaceBreakdown(undefined), null)
  assert.equal(spaceBreakdown({ dataset: 0, snapshots: 0, children: 0, refReservation: 0 }), null)
})

test('spaceBreakdown never shows 100% beside another part', () => {
  const b = spaceBreakdown({ dataset: 2 * 1024 * GiB, snapshots: 3 * GiB, children: 0, refReservation: 0 })
  assert.deepEqual(b?.parts.map(p => p.pct), [99, 0])
})
