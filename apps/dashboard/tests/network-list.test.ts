import { test } from 'node:test'
import assert from 'node:assert/strict'
import { matchInterface, sortPorts, splitInterfaces } from '../src/lib/network-list.ts'

const nic = (device: string, over = {}) => ({ device, connection: `Wired ${device}`, state: 'connected', addresses: [`10.0.${device.length}.1/24`], gateway: '', ...over })

test('the interface with the way out comes first, spare ports apart, in natural order', () => {
  const { used, idle } = splitInterfaces([nic('vlan20'), nic('vlan3'), nic('eno2', { state: 'disconnected', addresses: [] }), nic('eno1', { gateway: '192.168.1.1' }), nic('eno10', { state: 'unavailable', addresses: [] })])
  assert.deepEqual(used.map(i => i.device), ['eno1', 'vlan3', 'vlan20'])
  assert.deepEqual(idle.map(i => i.device), ['eno2', 'eno10'])
})

test('an interface is found by its name, its connection or its address', () => {
  assert.equal(matchInterface(nic('vlan20'), 'VLAN2'), true)
  assert.equal(matchInterface(nic('vlan20'), '10.0.6'), true)
  assert.equal(matchInterface(nic('vlan20'), 'wired'), true)
  assert.equal(matchInterface(nic('vlan20'), 'wlan'), false)
})

test('live ports keep their place whatever the traffic', () => {
  const p = (name: string, up: boolean, addrs: string[] = []) => ({ name, up, addrs })
  assert.deepEqual(sortPorts([p('eth10', true, ['a']), p('eth1', false), p('eth2', true, ['a']), p('eth3', true)]).map(x => x.name), ['eth2', 'eth10', 'eth3', 'eth1'])
})
