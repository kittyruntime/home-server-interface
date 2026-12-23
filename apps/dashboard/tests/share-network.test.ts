import { test } from 'node:test'
import assert from 'node:assert/strict'
import { networkLabel, nfsAddress, overlaps } from '../src/lib/share-network.ts'

const lan = { address: '192.168.1.48', network: '192.168.1.0/24', device: 'enp2s0', viewer: false }
const lab = { address: '10.42.0.2', network: '10.42.0.0/24', device: 'enp3s0', viewer: true }
const all = [lab, lan]

test('a network overlaps the addresses and networks it holds', () => {
  assert.equal(overlaps('192.168.1.0/24', lan.network), true)
  assert.equal(overlaps('192.168.1.77', lan.network), true)
  assert.equal(overlaps('192.168.0.0/16', lan.network), true)
  assert.equal(overlaps('192.168.1.0/24', lab.network), false)
  assert.equal(overlaps('fd00::/64', lan.network), false)
})

test('NFS gets the address of a network that may mount it', () => {
  assert.deepEqual(nfsAddress(all, lab, ['192.168.1.0/24']), { address: lan, open: true })
  assert.deepEqual(nfsAddress(all, lab, ['10.42.0.7', '192.168.1.0/24']), { address: lab, open: true })
  assert.deepEqual(nfsAddress(all, lab, ['172.16.0.0/16']), { address: lab, open: false })
  assert.deepEqual(nfsAddress(all, lab, ['fd00::/64']), { address: lab, open: true })
  assert.deepEqual(nfsAddress([], undefined, ['192.168.1.0/24']), { address: undefined, open: true })
})

test('two cards on one network are told apart by their address', () => {
  assert.equal(networkLabel(lan, all), '192.168.1.0/24')
  assert.equal(networkLabel(lan, [lan, { ...lan, address: '192.168.1.49' }]), '192.168.1.48')
})
