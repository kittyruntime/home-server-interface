import { test } from 'node:test'
import assert from 'node:assert/strict'
import { filterCommands, isTypingTarget, paletteShortcut, type Command } from '../src/lib/command-palette.ts'

const cmd = (id: string, label: string, keywords: string[] = []): Command => ({ id, group: 'settings', label, keywords, target: { app: 'settings' } })

test('filterCommands matches words in any order, labels first', () => {
  const all = [cmd('a', 'Users'), cmd('b', 'Data backups', ['restic', 'repository']), cmd('c', 'Backups of the configuration'), cmd('d', 'Updates')]
  assert.deepEqual(filterCommands('backup', all).map(c => c.id), ['c', 'b'])
  assert.deepEqual(filterCommands('data back', all).map(c => c.id), ['b'])
  assert.deepEqual(filterCommands('restic', all).map(c => c.id), ['b'])
  assert.deepEqual(filterCommands('', all).map(c => c.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(filterCommands('zzz', all), [])
})

test('filterCommands ignores accents and case', () => {
  const all = [cmd('a', 'Mises \u00e0 jour'), cmd('b', 'R\u00e9seau')]
  assert.deepEqual(filterCommands('reseau', all).map(c => c.id), ['b'])
  assert.deepEqual(filterCommands('MISES A', all).map(c => c.id), ['a'])
})

test('paletteShortcut: Ctrl or Cmd + K anywhere, / outside a text field', () => {
  const ev = (key: string, o: Partial<KeyboardEvent> = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o }) as KeyboardEvent
  assert.equal(paletteShortcut(ev('k', { ctrlKey: true }), false), true)
  assert.equal(paletteShortcut(ev('K', { metaKey: true }), true), true)
  assert.equal(paletteShortcut(ev('k', { ctrlKey: true, shiftKey: true }), false), false)
  assert.equal(paletteShortcut(ev('/'), false), true)
  assert.equal(paletteShortcut(ev('/'), true), false)
  assert.equal(paletteShortcut(ev('/', { ctrlKey: true }), false), false)
  assert.equal(paletteShortcut(ev('k'), false), false)
})

test('isTypingTarget: fields, editable content and a select', () => {
  assert.equal(isTypingTarget({ tagName: 'INPUT', isContentEditable: false, type: 'text' } as unknown as EventTarget), true)
  assert.equal(isTypingTarget({ tagName: 'INPUT', isContentEditable: false, type: 'checkbox' } as unknown as EventTarget), false)
  assert.equal(isTypingTarget({ tagName: 'TEXTAREA', isContentEditable: false } as unknown as EventTarget), true)
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget), true)
  assert.equal(isTypingTarget({ tagName: 'SELECT', isContentEditable: false } as unknown as EventTarget), true)
  assert.equal(isTypingTarget({ tagName: 'BUTTON', isContentEditable: false } as unknown as EventTarget), false)
  assert.equal(isTypingTarget(null), false)
})
