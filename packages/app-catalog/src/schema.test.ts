import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// The public catalog repository validates its apps with schema/, exported
// from the zod schema HSI reads: a change to one without the other fails here.
test('schema/app-manifest.schema.json is the export of the manifest format', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hsi-schema-'))
  const root = path.resolve(import.meta.dirname, '..')
  execFileSync('npx', ['tsx', 'scripts/export-schema.ts', path.join(dir, 'm.json'), path.join(dir, 'w.json')], { cwd: root, stdio: 'pipe' })
  for (const [made, kept] of [['m.json', 'app-manifest.schema.json'], ['w.json', 'app-widgets.schema.json']]) {
    assert.equal(readFileSync(path.join(dir, made), 'utf8'), readFileSync(path.join(root, 'schema', kept), 'utf8'),
      'run `pnpm --filter @app/app-catalog schema` and copy schema/ to the catalog repository')
  }
})
