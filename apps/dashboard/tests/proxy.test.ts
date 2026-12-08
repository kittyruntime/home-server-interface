import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isLocalName } from '../src/lib/proxy.ts'

// Same table as the worker's TestIsLocalName: both sides must agree on which
// names get a certificate from the local authority.
test('local names', () => {
  for (const h of ['jellyfin.lan', 'nas.local', 'x.home.arpa', 'a.internal', 'nas', '192.168.1.10', 'fd00::1', ' Jellyfin.LAN. ']) {
    assert.equal(isLocalName(h), true, h)
  }
  for (const h of ['jellyfin.example.com', 'example.lan.example.com']) {
    assert.equal(isLocalName(h), false, h)
  }
})
