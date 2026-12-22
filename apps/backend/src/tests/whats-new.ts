import assert from 'node:assert/strict'
import './setup'

const { changelogBetween, whatsNewFrom } = await import('../services/whats-new')

const CHANGELOG = `# Changelog

## [Unreleased]

- not released

## [1.10.0] - 2026-12-22

### Added

- ten

## [1.9.1] - 2026-12-20

- nine one

## [1.9.0] - 2026-12-01

- nine
`

// Each version after the one seen, whatever the update skipped, never beyond the installed one.
{
  const versions = (from: string, to: string) => changelogBetween(CHANGELOG, from, to).map(r => r.version)
  assert.deepEqual(versions('v1.9.0', 'v1.10.0'), ['v1.10.0', 'v1.9.1'], 'numbers, not text: 1.10 comes after 1.9')
  assert.deepEqual(versions('v1.9.0', 'v1.9.1'), ['v1.9.1'])
  assert.deepEqual(versions('v1.10.0', 'v1.10.0'), [])
  assert.deepEqual(changelogBetween(CHANGELOG, 'v1.9.1', 'v1.10.0'), [{ version: 'v1.10.0', date: '2026-12-22', notes: '### Added\n\n- ten' }])
}

// Who is shown something, and from which version.
{
  const old = new Date('2026-01-01T00:00:00Z')
  const result = (o: object = {}) => ({ from: 'v1.9.0', to: 'v1.10.0', status: 'success', step: 'health', reason: '', at: '2026-12-22T10:00:00Z', ...o })
  const worker = (o: object = {}) => ({ last: null, current: 'v1.10.0', previous: [], ...o })
  assert.equal(whatsNewFrom('v1.10.0', 'v1.10.0', null, old), null, 'already seen')
  assert.equal(whatsNewFrom('v1.9.0', 'v1.10.0', null, old), 'v1.9.0', 'since the last one seen')
  assert.equal(whatsNewFrom('v1.10.0', 'v1.9.0', null, old), null, 'nothing after a rollback')
  assert.equal(whatsNewFrom(undefined, 'v1.10.0', worker(), old), null, 'a fresh install')
  assert.equal(whatsNewFrom(undefined, 'v1.10.0', worker({ last: result() }), old), 'v1.9.0', 'the first update with this feature')
  assert.equal(whatsNewFrom(undefined, 'v1.10.0', worker({ last: result() }), new Date('2026-12-23T00:00:00Z')), null, 'an administrator created since')
  const snapshot = { version: 'v1.9.0', snapshot: '/s', snapshotCreated: '2026-12-22T09:59:00Z' }
  assert.equal(whatsNewFrom(undefined, 'v1.10.0', worker({ rollbackTarget: snapshot }), old), 'v1.9.0', 'the worker has not written its result yet')
  assert.equal(whatsNewFrom(undefined, 'v1.10.0', worker({ last: result({ from: 'v1.10.0', to: 'v1.11.0', status: 'rolled-back' }), rollbackTarget: snapshot }), old), null, 'a failed update brings nothing')
}

// The preference is kept apart from the ones the dashboard syncs.
{
  const { mergePrefs, parsePrefs } = await import('../trpc/routers/user')
  assert.deepEqual(mergePrefs(parsePrefs({ whatsNewSeen: 'v1.10.0' }), parsePrefs({ locale: 'fr' })), { whatsNewSeen: 'v1.10.0', locale: 'fr' })
}
