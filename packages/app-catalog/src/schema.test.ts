import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// The public catalog repository validates its apps with schema/, exported
// from the zod schema HSI reads: a change to one without the other fails here.
test('schema/app-manifest.schema.json is the export of the manifest format', () => {
  const out = path.join(mkdtempSync(path.join(tmpdir(), 'hsi-schema-')), 'schema.json')
  const root = path.resolve(import.meta.dirname, '..')
  execFileSync('npx', ['tsx', 'scripts/export-schema.ts', out], { cwd: root, stdio: 'pipe' })
  assert.equal(readFileSync(out, 'utf8'), readFileSync(path.join(root, 'schema/app-manifest.schema.json'), 'utf8'),
    'run `pnpm --filter @app/app-catalog schema` and copy schema/ to the catalog repository')
})
