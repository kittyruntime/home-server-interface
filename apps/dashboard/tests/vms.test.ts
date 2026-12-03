import { test } from 'node:test'
import assert from 'node:assert/strict'
import { vmActions, vmNetworkLabel, type Vm } from '../src/lib/vms.ts'

const vm = (over: Partial<Vm> = {}): Vm => ({
  name: 'apps', state: 'running', cpus: 2, memoryMiB: 4096, autostart: false, vnc: true, desktop: false, internal: false,
  addresses: [], disks: [], nics: [{ kind: 'bridge', source: 'br0', model: 'virtio', mac: 'm' }], ...over,
})

test('vmActions offers what the state allows', () => {
  assert.deepEqual(vmActions(vm()), ['screen', 'shutdown', 'reboot', 'destroy'])
  assert.deepEqual(vmActions(vm({ vnc: false })), ['shutdown', 'reboot', 'destroy'])
  assert.deepEqual(vmActions(vm({ state: 'shut off' })), ['start'])
  assert.deepEqual(vmActions(vm({ state: 'crashed' })), ['start'])
  assert.deepEqual(vmActions(vm({ state: 'paused' })), ['destroy'])
  assert.deepEqual(vmActions(vm({ state: 'in shutdown' })), ['destroy'])
})

test('vmNetworkLabel names the main network', () => {
  assert.equal(vmNetworkLabel(vm()), 'local')
  assert.equal(vmNetworkLabel(vm({ nics: [{ kind: 'direct', source: 'enp3s0', model: '', mac: '' }] })), 'local')
  assert.equal(vmNetworkLabel(vm({ nics: [{ kind: 'network', source: 'default', model: '', mac: '' }] })), 'nat')
  assert.equal(vmNetworkLabel(vm({ nics: [{ kind: 'user', source: '', model: '', mac: '' }] })), 'other')
  assert.equal(vmNetworkLabel(vm({ nics: [] })), 'none')
  assert.equal(vmNetworkLabel(vm({ nics: [{ kind: 'network', source: 'hsi-internal', model: '', mac: '' }] })), 'internal')
})

import { createInput, validateCreate, defaultForm } from '../src/lib/vms.ts'

const host = { cpus: 8, memoryMiB: 16384 }

test('validateCreate names each field that is wrong', () => {
  const ok = { ...defaultForm(), name: 'apps', iso: '/srv/iso/d.iso', mountPoint: '/srv/data' }
  assert.deepEqual(validateCreate(ok, host, []), [])
  assert.deepEqual(validateCreate({ ...ok, name: 'a b' }, host, []), ['name'])
  assert.deepEqual(validateCreate(ok, host, ['apps']), ['nameTaken'])
  assert.deepEqual(validateCreate({ ...ok, memoryGiB: 0.25 }, host, []), ['memory'])
  assert.deepEqual(validateCreate({ ...ok, memoryGiB: 17 }, host, []), ['memory'])
  assert.deepEqual(validateCreate({ ...ok, cpus: 9 }, host, []), ['cpus'])
  assert.deepEqual(validateCreate({ ...ok, iso: '' }, host, []), ['iso'])
  assert.deepEqual(validateCreate({ ...ok, mountPoint: '' }, host, []), ['volume'])
  assert.deepEqual(validateCreate({ ...ok, diskGiB: 0 }, host, []), ['disk'])
})

test('createInput turns the form into the plan input', () => {
  const f = { ...defaultForm(), name: 'apps', iso: '/srv/iso/d.iso', mountPoint: '/srv/data', memoryGiB: 2.5 }
  assert.deepEqual(createInput(f), {
    name: 'apps', iso: '/srv/iso/d.iso', cpus: 2, memoryMiB: 2560, diskGiB: 32, mountPoint: '/srv/data',
    desktop: false, network: 'local', internal: false,
  })
})
