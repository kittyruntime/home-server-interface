import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appMeters, fmtPct, vmMeters } from '../src/lib/usage.ts'

const GIB = 1024 ** 3

test('an app uses what its own containers use together', () => {
  const stats = { memory: 8 * GIB, containers: [
    { name: 'shop-web', cpuPct: 10, memory: GIB }, { name: 'shop-db', cpuPct: 2.4, memory: GIB }, { name: 'other', cpuPct: 80, memory: 4 * GIB }] }
  const [cpu, memory] = appMeters([{ name: 'shop-web' }, { name: 'shop-db' }], stats)
  assert.deepEqual([cpu!.value, memory!.value, memory!.high], ['12 %', '2.00 GB', false])
  assert.deepEqual(appMeters([{ name: 'off' }], stats), [])
  assert.deepEqual(appMeters([{ name: 'shop-web' }], null), [])
})

test('a VM that is off still shows what its disk takes', () => {
  const vm = { cpus: 2, memoryMiB: 4096 }
  const disks = [{ capacity: 32 * GIB, used: 8 * GIB }]
  assert.deepEqual(vmMeters(vm, { cpuPct: null, memory: null, memoryFrom: '', disks }).map(m => [m.key, m.value]), [['disk', '8.00 GB']])
  const on = vmMeters(vm, { cpuPct: 0.3, memory: 3 * GIB, memoryFrom: 'guest', disks })
  assert.deepEqual(on.map(m => [m.key, m.value, m.high]), [['cpu', '< 1 %', false], ['memory', '3.00 GB', false], ['disk', '8.00 GB', false]])
  // A guest short of memory is worth a look; what the server sees says nothing.
  const full = (memoryFrom: string) => vmMeters(vm, { cpuPct: 5, memory: 3.9 * GIB, memoryFrom, disks }).map(m => m.high)
  assert.deepEqual([full('guest'), full('host')], [[false, true, false], [false, false, false]])
  assert.equal(on[1]!.detail.key, 'usage.vmMemoryGuest')
  assert.deepEqual(vmMeters(vm, undefined), [])
})

test('percentages', () => assert.deepEqual([0, 0.4, 1, 99.6].map(fmtPct), ['0 %', '< 1 %', '1 %', '100 %']))
