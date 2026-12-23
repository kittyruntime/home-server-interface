import { test } from 'node:test'
import assert from 'node:assert/strict'
import { titleOf } from '../src/lib/page-title.ts'

test('a tab names the app, then what is open in it', () => {
  assert.equal(titleOf('Storage', 'Volumes'), 'Storage \u00b7 Volumes')
  assert.equal(titleOf('Apps', undefined), 'Apps')
  assert.equal(titleOf('Files', 'Files'), 'Files')
  assert.equal(titleOf(null, ''), 'HSI')
})
