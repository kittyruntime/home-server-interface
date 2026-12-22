import assert from 'node:assert/strict'
import test from 'node:test'
import { parseReleaseNotes } from '../src/lib/release-notes.ts'
import { takeWhatsNew } from '../src/lib/whats-new.ts'

const release = { version: 'v2.0.0', date: null, notes: '- x' }
function api(news: object, save: () => Promise<unknown> = async () => ({})) {
  const saved: unknown[] = []
  return { saved, update: { whatsNew: { query: async () => news } }, user: { updatePreferences: { mutate: async (p: unknown) => { saved.push(p); return save() } } } }
}

test('the news is recorded as seen before it shows', async () => {
  const a = api({ current: 'v2.0.0', settle: true, releases: [release], more: false })
  assert.equal((await takeWhatsNew(a as never))?.releases.length, 1)
  assert.deepEqual(a.saved, [{ whatsNewSeen: 'v2.0.0' }])
})

test('nothing shows when it cannot be recorded, so it never comes back at every load', async () => {
  const a = api({ current: 'v2.0.0', settle: true, releases: [release], more: false }, async () => { throw new Error('offline') })
  assert.equal(await takeWhatsNew(a as never), null)
})

test('a fresh install records its version and shows nothing', async () => {
  const a = api({ current: 'v2.0.0', settle: true, releases: [], more: false })
  assert.equal(await takeWhatsNew(a as never), null)
  assert.equal(a.saved.length, 1)
})

test('a wrapped changelog entry stays one entry', () => {
  const blocks = parseReleaseNotes('### Added\n\n- one\n  goes on\n- two\n\nA paragraph\non two lines')
  assert.deepEqual(blocks.map(b => [b.k, b.children.map(c => c.v).join('')]),
    [['h', 'Added'], ['li', 'one goes on'], ['li', 'two'], ['p', 'A paragraph on two lines']])
})
