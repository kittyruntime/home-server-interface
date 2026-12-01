import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TEMPLATES, appTemplates, installedPort, templateUrl } from '../src/lib/widget-templates.ts'

const jellyfin = {
  id: 'playing', appId: 'jellyfin', appName: 'Jellyfin', name: 'Jellyfin: playing now', hint: 'Make an API key.', port: 8096,
  path: '/Sessions', header: { name: 'X-Emby-Token' }, intervalSec: 60, widget: { display: 'list', value: 'count($1)', format: 'number' },
  translations: { fr: { name: 'Jellyfin : en lecture', hint: 'Cr\u00e9ez une cl\u00e9.' } },
}

test('the server keeps only its own command templates', () => {
  assert.ok(TEMPLATES.length > 0)
  assert.ok(TEMPLATES.every(t => t.kind === 'command'))
})

test('appTemplates names a catalog widget in the interface language', () => {
  const [fr] = appTemplates([jellyfin], 'fr')
  assert.equal(fr!.id, 'app:jellyfin:playing')
  assert.equal(fr!.name, 'Jellyfin : en lecture')
  assert.equal(appTemplates([jellyfin], 'de')[0]!.name, 'Jellyfin: playing now')
  assert.equal(templateUrl(fr!), 'http://127.0.0.1:8096/Sessions')
})

test('installedPort takes the host port the app publishes the API on', () => {
  const [tp] = appTemplates([jellyfin], 'en')
  assert.equal(installedPort(tp!, [{ hostPort: 8443, containerPort: 8920 }, { hostPort: 18096, containerPort: 8096 }]), 18096)
  assert.equal(installedPort(tp!, [{ hostPort: 9000, containerPort: 80 }]), 9000)
  assert.equal(installedPort(tp!, undefined), undefined)
})
