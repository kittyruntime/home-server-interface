import { test } from 'node:test'
import assert from 'node:assert/strict'
import { editForm, editInput, validateEdit, vmActions, vmNetworkLabel, vmPending, type Vm } from '../src/lib/vms.ts'

const vm = (over: Partial<Vm> = {}): Vm => ({
  name: 'apps', state: 'running', cpus: 2, memoryMiB: 4096, autostart: false, vnc: true, desktop: false, internal: false,
  addresses: [], disks: [], nics: [{ kind: 'bridge', source: 'br0', model: 'virtio', mac: 'm' }],
  nextCpus: 2, nextMemoryMiB: 4096, cdrom: '', ...over,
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

import { isoEntries, parentDir, isoStartDir } from '../src/lib/vms.ts'

test('isoEntries keeps folders and .iso files, folders first, hidden ones out', () => {
  const e = (name: string, type: 'dir' | 'file') => ({ name, path: `/mnt/${name}`, type, size: type === 'file' ? 1 : null, mtime: '' })
  const got = isoEntries([e('b.iso', 'file'), e('notes.txt', 'file'), e('isos', 'dir'), e('.cache', 'dir'), e('A.ISO', 'file'), e('apps', 'dir')])
  assert.deepEqual(got.map(x => x.name), ['apps', 'isos', 'A.ISO', 'b.iso'])
})

test('parentDir and isoStartDir', () => {
  assert.equal(parentDir('/mnt/isos'), '/mnt')
  assert.equal(parentDir('/mnt'), '/')
  assert.equal(parentDir('/'), '/')
  assert.equal(isoStartDir('/mnt/isos/a.iso', []), '/mnt/isos')
  assert.equal(isoStartDir('', ['/srv/data/iso/x.iso']), '/srv/data/iso')
  assert.equal(isoStartDir('', []), '/')
})

import { supportLines } from '../src/lib/vms.ts'

const capsOf = (over: Record<string, unknown> = {}) => ({
  availability: { available: true, missing: '' as const },
  caps: { kvm: true, uefi: true, secureBoot: true, tpm: true, buses: ['virtio', 'sata'] },
  network: { bridge: 'br0', iface: 'br0', canBridge: false, why: '' as const },
  container: '', virtio: true, ...over,
})

test('supportLines: everything there gives no missing line', () => {
  assert.equal(supportLines(capsOf()).filter(l => !l.ok).length, 0)
})

test('supportLines: each missing piece says what to do, missing ones first', () => {
  const lines = supportLines(capsOf({
    caps: { kvm: true, uefi: false, secureBoot: false, tpm: false, buses: [] },
    network: { bridge: '', iface: 'eth0', canBridge: false, why: 'container' },
    container: 'lxc',
  }))
  // Without UEFI, Secure Boot is no line of its own: it comes with it.
  assert.deepEqual(lines.filter(l => !l.ok).map(l => l.key), ['uefi', 'tpm', 'bridge'])
  assert.equal(lines.find(l => l.key === 'container')?.ok, true)
  assert.deepEqual(lines.slice(0, 3).map(l => l.ok), [false, false, false])
  assert.equal(lines.find(l => l.key === 'uefi')?.hint, 'ovmf')
  assert.equal(lines.find(l => l.key === 'tpm')?.hint, 'swtpm')
  assert.equal(lines.find(l => l.key === 'bridge')?.hint, 'container')
})

test('supportLines: no container line outside a container', () => {
  assert.equal(supportLines(capsOf()).some(l => l.key === 'container'), false)
})

test('supportLines: Secure Boot missing on its own when UEFI is there', () => {
  const lines = supportLines(capsOf({ caps: { kvm: true, uefi: true, secureBoot: false, tpm: true, buses: [] } }))
  assert.deepEqual(lines.filter(l => !l.ok).map(l => l.key), ['secureBoot'])
})

import { supportSections } from '../src/lib/vms.ts'

test('supportSections groups the lines and counts what is missing', () => {
  const s = supportSections(capsOf({
    caps: { kvm: true, uefi: false, secureBoot: false, tpm: false, buses: [] },
    network: { bridge: '', iface: 'eth0', canBridge: true, why: '' },
  }))
  assert.deepEqual(s.virtualization.map(l => l.key), ['uefi', 'tpm', 'kvm'])
  assert.deepEqual(s.network.map(l => l.key), ['bridge'])
  assert.equal(s.missing, 3)
  assert.equal(s.container, '')
  assert.equal(supportSections(capsOf()).missing, 0)
})

test('editing a VM sends only what changed', () => {
  const GIB = 1024 ** 3
  const v = vm({ state: 'running', cpus: 2, memoryMiB: 4096, nextCpus: 2, nextMemoryMiB: 4096, cdrom: 'sda',
    disks: [{ device: 'disk', path: '/srv/data/vms/a.qcow2', target: 'vda' }, { device: 'cdrom', path: '/srv/iso/d.iso', target: 'sda' }] })
  const use = { name: 'a', cpuPct: 1, memory: 1, memoryFrom: 'host' as const, disks: [
    { target: 'vda', capacity: 32 * GIB, used: GIB, growable: true }, { target: 'vdb', capacity: GIB, used: GIB, growable: false }] }
  const from = editForm(v, use)
  assert.deepEqual(from, { cpus: 2, memoryGiB: 4, iso: '/srv/iso/d.iso', disks: { vda: 32 } })
  assert.equal(editInput('a', from, editForm(v, use)), null)
  assert.deepEqual(editInput('a', from, { cpus: 4, memoryGiB: 6.5, iso: '', disks: { vda: 64 } }),
    { name: 'a', cpus: 4, memoryMiB: 6656, disk: { target: 'vda', gib: 64 }, iso: '' })
  const host = { cpus: 8, memoryMiB: 16384 }
  assert.deepEqual(validateEdit(from, from, host), [])
  assert.deepEqual(validateEdit(from, { cpus: 9, memoryGiB: 32, iso: '', disks: { vda: 16 } }, host), ['cpus', 'memory', 'disk'])
  assert.deepEqual(validateEdit(from, { ...from, disks: { vda: '' as unknown as number } }, host), ['disk'])
  // Set by hand beyond this server, and left alone.
  assert.deepEqual(validateEdit({ ...from, cpus: 32 }, { ...from, cpus: 32, memoryGiB: 8 }, host), [])
  assert.equal(vmPending(v), false)
  assert.equal(vmPending({ ...v, nextCpus: 4 }), true)
  assert.equal(vmPending({ ...v, nextCpus: 4, state: 'shut off' }), false)
})
