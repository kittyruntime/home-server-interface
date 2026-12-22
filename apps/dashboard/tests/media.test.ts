import assert from 'node:assert/strict'
import test from 'node:test'
import { categoryOf, hasThumb, isViewable, needsRendering } from '../src/lib/file-category.ts'
import { chooseView, normalizeFolderViews, suggestedView, viewOf } from '../src/lib/folder-view.ts'
import { GAP, layoutGallery, monthOf, rowsBetween, stepGallery } from '../src/lib/gallery-rows.ts'
import { FIT, fitted, MAX_ZOOM, settle, zoomAt } from '../src/lib/pan-zoom.ts'
import { subtitlesFor, toVtt } from '../src/lib/subtitles.ts'

const file = (name: string, mtime = '2024-07-10T12:00:00Z') => ({ name, path: `/p/${name}`, type: 'file' as const, mtime })
const dir = (name: string) => ({ name, path: `/p/${name}`, type: 'dir' as const, mtime: '2024-01-01T12:00:00Z' })
const many = (n: number, ext: string) => Array.from({ length: n }, (_, i) => file(`${i}.${ext}`))

test('files fall in the families people think in', () => {
  assert.deepEqual(['A.JPG', 'b.mkv', 'c.flac', 'd.pdf', 'e.zip', 'f', '.jpg'].map(categoryOf), ['image', 'video', 'audio', 'document', 'archive', 'other', 'other'])
  assert.ok(hasThumb('x.heic') && needsRendering('x.heic') && !needsRendering('x.jpg'))
  assert.ok(!hasThumb('x.svg') && !isViewable('x.svg') && isViewable('x.mp3'))
})

test('a folder of photos or films asks for its own view, any other does not', () => {
  assert.equal(suggestedView([...many(20, 'jpg'), ...many(2, 'mp4'), file('notes.txt'), dir('old')]), 'gallery')
  assert.equal(suggestedView([...many(4, 'mkv'), file('film.srt')]), 'grid')
  assert.equal(suggestedView(many(3, 'png')), null, 'a few pictures are not an album')
  assert.equal(suggestedView([...many(10, 'jpg'), ...many(20, 'ts2')]), null, 'mostly something else')
  assert.equal(suggestedView([dir('a'), dir('b')]), null)
})

test('a view picked in such a folder stays there, elsewhere it is for all', () => {
  assert.equal(viewOf('/p', 'list', [], 'gallery'), 'gallery')
  const kept = chooseView('/p', 'list', [], 'gallery')
  assert.deepEqual(kept, { folderViews: [{ path: '/p', view: 'list' }] })
  assert.equal(viewOf('/p', 'grid', kept.folderViews, 'gallery'), 'list')
  assert.deepEqual(chooseView('/p', 'gallery', kept.folderViews, 'gallery'), { folderViews: [] }, 'back to what suits it')
  assert.deepEqual(chooseView('/q', 'grid', kept.folderViews, null), { view: 'grid', folderViews: kept.folderViews })
  assert.deepEqual(normalizeFolderViews([{ path: '/a', view: 'grid' }, { path: '/a', view: 'list' }, { path: 'b', view: 'grid' }, { path: '/c', view: 'x' }, null]), [{ path: '/a', view: 'grid' }])
})

test('the gallery: folders, months, then the other files, with no gap nor overlap', () => {
  const items = [dir('d'), file('a.jpg'), file('b.jpg'), file('c.jpg', '2024-06-02T12:00:00Z'), file('n.txt')]
  const g = layoutGallery(items, 412, 100, i => i.name.endsWith('.jpg'))
  assert.equal(g.columns, 4)
  assert.equal(g.tile * 4 + GAP * 3, 412)
  assert.deepEqual(g.rows.map(r => r.kind), ['folders', 'title', 'tiles', 'title', 'tiles', 'title', 'files'])
  assert.deepEqual(g.rows.filter(r => r.month).map(r => r.month), ['2024-07', '2024-06'])
  let top = 0
  for (const r of g.rows) { assert.equal(r.top, top); top += r.height }
  assert.equal(g.height, top)
  assert.equal(new Set(g.rows.map(r => r.key)).size, g.rows.length)
  assert.equal(monthOf('not a date'), '')
})

test('ten thousand photos hold a few rows at a time', () => {
  const g = layoutGallery(many(10_000, 'jpg'), 1200, 170, () => true)
  const shown = rowsBetween(g.rows, 50_000, 50_800)
  assert.ok(shown.length > 5 && shown.length < 20, String(shown.length))
})

test('arrows move through the gallery as one sees it', () => {
  const g = layoutGallery([...many(5, 'jpg'), file('z.jpg', '2020-01-01T12:00:00Z')], 308, 100, () => true) // 3 a row
  const go = (from: string | null, key: string) => stepGallery(g.rows, from && `/p/${from}`, key)?.name ?? null
  assert.equal(go(null, 'ArrowDown'), '0.jpg')
  assert.equal(go('2.jpg', 'ArrowRight'), '3.jpg')
  assert.equal(go('0.jpg', 'ArrowDown'), '3.jpg')
  assert.equal(go('2.jpg', 'ArrowDown'), '4.jpg', 'a shorter row: its last one')
  assert.equal(go('4.jpg', 'ArrowDown'), 'z.jpg', 'over the title')
  assert.equal(go('0.jpg', 'ArrowUp'), null)
  assert.equal(go('0.jpg', 'End'), 'z.jpg')
})

test('zooming keeps the point under the pointer, and the picture on screen', () => {
  const screen = { width: 1000, height: 800 }, picture = { width: 1000, height: 600 }
  const v = zoomAt(FIT, 2, 100, 50, picture, screen)
  assert.deepEqual(v, { scale: 2, x: -100, y: -50 })
  assert.deepEqual(settle({ scale: 2, x: 9999, y: -9999 }, picture, screen), { scale: 2, x: 500, y: -200 })
  assert.deepEqual(zoomAt(v, 0.2, 0, 0, picture, screen), FIT)
  assert.equal(zoomAt(v, 99, 0, 0, picture, screen).scale, MAX_ZOOM)
  assert.deepEqual(fitted({ width: 4000, height: 1000 }, screen), { width: 1000, height: 250 })
  assert.deepEqual(fitted({ width: 40, height: 10 }, screen), { width: 40, height: 10 }, 'a small picture stays small')
})

test('subtitles beside a film, in the browser\'s format', () => {
  const near = ['Film.mkv', 'Film.srt', 'Film.fr.srt', 'Film 2.srt', 'Film.nfo'].map(n => file(n))
  assert.deepEqual(subtitlesFor('Film.mkv', near).map(s => s.label), ['', 'fr'])
  assert.equal(toVtt('﻿1\r\n00:00:01,500 --> 00:00:02,000\r\nHello, you\r\n'), 'WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000\nHello, you\n')
  assert.equal(toVtt('WEBVTT\n\nx'), 'WEBVTT\n\nx')
})
