import assert from 'node:assert/strict'
import test from 'node:test'
import { hasRights, inheritedRights, noRights, rightsOf, toggleRight, withRights, type Permission } from '../src/lib/access.ts'

const r = (s: string) => ({ canRead: s.includes('r'), canWrite: s.includes('w'), canDelete: s.includes('d'), canShare: s.includes('s') })
const perm = (subjectType: 'user' | 'group', subjectId: string, placeId: string, s: string): Permission => ({ ...r(s), subjectType, subjectId, placeId })

test('writing, deleting and sharing bring reading along', () => {
  assert.deepEqual(toggleRight(noRights(), 'canWrite'), r('rw'))
  assert.deepEqual(toggleRight(noRights(), 'canShare'), r('rs'))
  assert.deepEqual(toggleRight(r('rwd'), 'canWrite'), r('rd'))
})

test('without reading nothing remains', () => {
  assert.deepEqual(toggleRight(r('rwds'), 'canRead'), noRights())
})

test('groups add up, and only those that give something are named', () => {
  const groups = [
    { id: 'g1', name: 'family', members: [{ userId: 'u' }] },
    { id: 'g2', name: 'kids', members: [{ userId: 'u' }] },
    { id: 'g3', name: 'work', members: [{ userId: 'u' }] },
    { id: 'g4', name: 'others', members: [{ userId: 'x' }] },
  ]
  const perms = [perm('group', 'g1', 'p', 'rw'), perm('group', 'g2', 'p', 'rd'), perm('group', 'g4', 'p', 'rwds'), perm('group', 'g3', 'q', 'r')]
  assert.deepEqual(inheritedRights(perms, groups, 'u', 'p'), { rights: r('rwd'), via: ['family', 'kids'] })
})

test('replacing rights touches one subject in one place, and none removes the line', () => {
  const perms = [perm('user', 'u', 'p', 'r'), perm('user', 'u', 'q', 'r'), perm('group', 'u', 'p', 'r')]
  const next = withRights(perms, 'user', 'u', 'p', r('rw'))
  assert.equal(next.length, 3)
  assert.deepEqual(rightsOf(next, 'user', 'u', 'p'), r('rw'))
  assert.ok(!hasRights(rightsOf(withRights(next, 'user', 'u', 'p', noRights()), 'user', 'u', 'p')))
  assert.equal(withRights(next, 'user', 'u', 'p', noRights()).length, 2)
})

test('a temporary password is easy to dictate and never the same', async () => {
  const { temporaryPassword } = await import('../src/lib/temporary-password.ts')
  const made = Array.from({ length: 200 }, temporaryPassword)
  for (const p of made) assert.match(p, /^[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}-[a-hjkmnp-z2-9]{4}$/)
  assert.equal(new Set(made).size, 200)
})
