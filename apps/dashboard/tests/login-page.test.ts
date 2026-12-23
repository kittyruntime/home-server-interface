import { test } from 'node:test'
import assert from 'node:assert/strict'
import { greetingKey, loginImageUrl, loginTone } from '../src/lib/login-page.ts'
import { GRADIENT_IDS } from '../src/lib/wallpaper-gradients.ts'

test('the clock takes a color that reads on the background', () => {
  assert.equal(loginTone({ kind: 'color', value: '#ffffff' }), 'dark')
  assert.equal(loginTone({ kind: 'color', value: '#0b1026' }), 'light')
  assert.equal(loginTone({ kind: 'image', version: '1' }), 'light')
  assert.equal(loginTone({ kind: 'auto' }), 'theme')
  assert.equal(loginTone({ kind: 'gradient', id: 'unknown' }), 'theme', 'drawn as the theme field')
  for (const id of GRADIENT_IDS) assert.notEqual(loginTone({ kind: 'gradient', id }), 'theme')
})

test('greetings follow the hour', () => {
  assert.deepEqual([4, 5, 11, 12, 17, 18, 23].map(greetingKey), ['evening', 'morning', 'morning', 'afternoon', 'afternoon', 'evening', 'evening'])
})

test('only an image has an address, which changes with it', () => {
  assert.equal(loginImageUrl({ kind: 'auto' }), null)
  assert.equal(loginImageUrl({ kind: 'image', version: '42' }), '/files/login-image?v=42')
})
