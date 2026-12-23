import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { roomForWindows } from '../src/lib/device.ts'

test('windows need room: not on a phone, upright or sideways', () => {
  assert.equal(roomForWindows(390, 390, 844, true), false)
  assert.equal(roomForWindows(844, 844, 390, true), false)
  assert.equal(roomForWindows(820, 820, 1180, true), true)
  assert.equal(roomForWindows(1400, 1920, 1080, false), true)
  assert.equal(roomForWindows(500, 1920, 1080, false), false, 'a narrow browser window')
})

test('backdrop-filter takes no variable: Safari before 18 ignores the prefixed rule then', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')
  assert.deepEqual(css.match(/backdrop-filter:[^;{}]*var\(.*/g), null)
})
