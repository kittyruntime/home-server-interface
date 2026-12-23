import { test } from 'node:test'
import assert from 'node:assert/strict'
import { byProject, canImport, publishedPorts } from '../src/lib/unmanaged-containers.ts'

test('containers are grouped by Compose project, the lone ones first', () => {
  const c = (name: string, composeProject: string | null) => ({ name, composeProject })
  const groups = byProject([c('web', 'blog'), c('redis', null), c('db', 'blog'), c('api', 'app')])
  assert.deepEqual(groups.map(g => [g.project, g.containers.map(x => x.name)]), [[null, ['redis']], ['app', ['api']], ['blog', ['db', 'web']]])
})

test('a port published on IPv4 and IPv6 shows once', () => {
  assert.equal(publishedPorts([{ hostPort: 8080 }, { hostPort: 8080 }, { hostPort: 53 }]), '53, 8080')
  assert.equal(publishedPorts([1, 2, 3, 4, 5].map(hostPort => ({ hostPort }))), '1, 2, 3 +2')
  assert.equal(publishedPorts([{ hostPort: 0 }]), '')
})

test('only the names an app can have are imported', () => {
  assert.ok(canImport('home_assistant-1'))
  for (const name of ['Plex', 'my.app', '-x', '']) assert.equal(canImport(name), false, name)
})
