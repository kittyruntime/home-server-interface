import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GRADIENT_IDS, gradientCss } from '../src/lib/wallpaper-gradients.ts'

test('every gradient id is a short lowercase word the server accepts', () => {
  assert.ok(GRADIENT_IDS.length >= 6)
  for (const id of GRADIENT_IDS) assert.match(id, /^[a-z]{2,20}$/)
})

test('gradientCss gives CSS for a known id and nothing for an unknown one', () => {
  assert.match(gradientCss('aurora')!, /gradient\(/)
  assert.equal(gradientCss('nope'), null)
  assert.equal(gradientCss('constructor'), null)
})

test('fittedSize keeps the ratio and never enlarges', async () => {
  const { fittedSize } = await import('../src/lib/wallpaper-size.ts')
  assert.deepEqual(fittedSize(6000, 4000), { w: 2560, h: 1707 })
  assert.deepEqual(fittedSize(3000, 5000), { w: 1536, h: 2560 })
  assert.deepEqual(fittedSize(1920, 1080), { w: 1920, h: 1080 })
})
