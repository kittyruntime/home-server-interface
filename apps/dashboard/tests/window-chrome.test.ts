import { test } from 'node:test'
import assert from 'node:assert/strict'
import { movesWindow } from '../src/lib/window-chrome.ts'

const at = (interactive: boolean) => ({ closest: () => (interactive ? {} : null) })

test('movesWindow: the empty part of a bar moves the window, a control does not', () => {
  assert.equal(movesWindow(at(false)), true)
  assert.equal(movesWindow(at(true)), false)
  assert.equal(movesWindow(null), false)
})
