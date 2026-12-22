import assert from 'node:assert/strict'
import './setup'

async function testAppearancePreferences() {
  const { parsePrefs, mergePrefs } = await import('../trpc/routers/user')
  assert.deepEqual(parsePrefs({ locale: 'fr', appearance: { theme: 'dracula', radius: 3 } }).appearance, { theme: 'dracula', radius: 3 })
  assert.equal(parsePrefs({ locale: 'fr', appearance: 'garbage' }).locale, 'fr')
  assert.equal(parsePrefs({ locale: 'fr', appearance: { radius: 99 } }).locale, 'fr')
  assert.deepEqual(parsePrefs({ appearance: { theme: 'night', accent: 'cyan', radius: 0, density: 'compact' } }).appearance,
    { theme: 'night', accent: 'cyan', radius: 0, density: 'compact' })
  const invalid = parsePrefs({ appearance: { theme: 'x'.repeat(33), accent: 'x'.repeat(17), radius: 5, density: 'x'.repeat(17) } }).appearance
  assert.equal(invalid?.theme, undefined)
  assert.equal(invalid?.accent, undefined)
  assert.equal(invalid?.radius, undefined)
  assert.equal(invalid?.density, undefined)
  assert.equal(parsePrefs({ appearance: { radius: 1.5 } }).appearance?.radius, undefined)

  assert.deepEqual(
    mergePrefs({ locale: 'fr', appearance: { theme: 'dracula', radius: 3 } }, parsePrefs({ appearance: 'garbage' })).appearance,
    { theme: 'dracula', radius: 3 },
  )
  assert.deepEqual(
    mergePrefs({ appearance: { theme: 'dracula', radius: 3 } }, parsePrefs({ appearance: { radius: 99, density: 'roomy' } })).appearance,
    { theme: 'dracula', radius: 3, density: 'roomy' },
  )
  assert.deepEqual(mergePrefs({ locale: 'fr' }, { theme: 'dark' }), { locale: 'fr', theme: 'dark' })
}
await testAppearancePreferences()

async function testFileManagerPreferences() {
  const { parsePrefs, mergePrefs } = await import('../trpc/routers/user')
  assert.deepEqual(
    parsePrefs({ fileManager: { sortField: 'type', sortDir: 'desc', columns: ['size'], showHidden: true, showRoot: false, view: 'grid' } }).fileManager,
    { sortField: 'type', sortDir: 'desc', columns: ['size'], showHidden: true, showRoot: false, view: 'grid' },
  )
  const bad = parsePrefs({ locale: 'fr', fileManager: { sortField: 'colour', columns: ['owner'], showHidden: 'yes', view: 'grid' } })
  assert.equal(bad.locale, 'fr')
  assert.equal(bad.fileManager?.view, 'grid')
  assert.equal(bad.fileManager?.sortField, undefined)
  assert.equal(bad.fileManager?.columns, undefined)
  assert.equal(bad.fileManager?.showHidden, undefined)
  assert.equal(parsePrefs({ locale: 'fr', fileManager: 'garbage' }).locale, 'fr')
  assert.deepEqual(
    mergePrefs({ fileManager: { sortField: 'size', showHidden: true } }, parsePrefs({ fileManager: { showHidden: false } })).fileManager,
    { sortField: 'size', showHidden: false },
  )
}
await testFileManagerPreferences()

async function testBookmarkPreferences() {
  const { parsePrefs, mergePrefs } = await import('../trpc/routers/user')
  const ok = parsePrefs({ fileManager: { bookmarks: [{ path: '/srv/media/films', label: 'Films' }, { path: '/srv/docs' }] } })
  assert.deepEqual(ok.fileManager?.bookmarks, [{ path: '/srv/media/films', label: 'Films' }, { path: '/srv/docs' }])
  const bad = parsePrefs({ fileManager: { view: 'grid', bookmarks: [{ path: '' }] } })
  assert.equal(bad.fileManager?.view, 'grid')
  assert.equal(bad.fileManager?.bookmarks, undefined)
  assert.equal(parsePrefs({ fileManager: { bookmarks: Array.from({ length: 51 }, (_, i) => ({ path: `/p${i}` })) } }).fileManager?.bookmarks, undefined)
  assert.deepEqual(
    mergePrefs({ fileManager: { view: 'grid', bookmarks: [{ path: '/a' }] } }, parsePrefs({ fileManager: { bookmarks: [] } })).fileManager,
    { view: 'grid', bookmarks: [] },
  )
}
await testBookmarkPreferences()

// Inline previews: passive media and PDF (shown by the browser's own viewer);
// never a type that runs as a document of this origin.
async function testInlinePreviewTypes() {
  const { guessMime, isInlineSafe } = await import('../utils/mime')
  for (const name of ['a.pdf', 'a.PDF', 'a.png', 'a.mp4', 'a.mp3']) assert.equal(isInlineSafe(guessMime(name)), true, name)
  for (const name of ['a.svg', 'a.html', 'a.xml', 'a.docx', 'a']) assert.equal(isInlineSafe(guessMime(name)), false, name)
}
await testInlinePreviewTypes()

async function testTrashPlaceOf() {
  const { placeOf, isTrashEntry } = await import('../services/trash')
  const places = [{ id: 'media', path: '/srv/media' }, { id: 'films', path: '/srv/media/films' }, { id: 'm2', path: '/srv/media2' }]
  assert.equal(placeOf(places, '/srv/media/films/a.mkv')?.id, 'films')
  assert.equal(placeOf(places, '/srv/media/music/b.flac')?.id, 'media')
  assert.equal(placeOf(places, '/srv/media2/x')?.id, 'm2')
  assert.equal(placeOf(places, '/srv/other'), null)
  assert.equal(isTrashEntry({ name: '.hsi-trash' }), true)
  assert.equal(isTrashEntry({ name: '.hsi-trash2' }), false)
}
await testTrashPlaceOf()

async function testVolumeGuardInterval() {
  const { guardIntervalMs } = await import('../services/volume-guard')
  assert.equal(guardIntervalMs(undefined), 60_000)
  assert.equal(guardIntervalMs('5000'), 5000)
  assert.equal(guardIntervalMs('10'), 60_000)
  assert.equal(guardIntervalMs('soon'), 60_000)
}
await testVolumeGuardInterval()
