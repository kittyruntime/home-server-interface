import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceLabel, keyBytes, pushSupport } from '../src/lib/push.ts'

test('pushSupport says why a browser cannot receive push', () => {
  const all = { secure: true, sw: true, push: true, notification: true }
  assert.equal(pushSupport(all), null)
  assert.equal(pushSupport({ ...all, secure: false }), 'insecure')
  assert.equal(pushSupport({ ...all, push: false }), 'unsupported')
})

test('keyBytes decodes a base64url VAPID key', () => {
  assert.deepEqual([...keyBytes('AQID_-8')], [1, 2, 3, 255, 239])
})

test('deviceLabel names the browser and the system', () => {
  assert.equal(deviceLabel('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'), 'Chrome on Android')
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1'), 'Safari on iOS')
  assert.equal(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox on Linux')
})
