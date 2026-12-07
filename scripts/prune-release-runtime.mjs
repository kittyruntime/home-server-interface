#!/usr/bin/env node
// Usage: node scripts/prune-release-runtime.mjs [runtime-dir]
// Removes from the release runtime (runtime/node_modules by default) what HSI
// never loads on the server, to keep the release archive small:
// - Prisma Studio and `prisma dev`: the release runs only `prisma migrate
//   deploy` and `prisma migrate resolve`. The CLI still loads a few CommonJS
//   entry points of @prisma/studio-core (dist/data) and @prisma/dev
//   (dist/*.cjs) at startup, so those stay with the packages they import
//   (CLI_IMPORTS); the Studio UI, the embedded Postgres (pglite) and every
//   package only they need go, found from runtime/package-lock.json.
// - The Prisma query compilers of the other databases, in the client and the
//   CLI (HSI uses SQLite).
// - Source maps, TypeScript declarations and better-sqlite3's C sources (its
//   module is already built).
// Prints what it removed and the size before and after.
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'

const runtimeDir = path.resolve(process.argv[2] ?? 'runtime')
const modulesDir = path.join(runtimeDir, 'node_modules')
const lock = JSON.parse(readFileSync(path.join(runtimeDir, 'package-lock.json'), 'utf8')).packages

// Packages whose own dependencies are not followed, and what the CLI's entry
// points in them import (checked when Prisma is updated: see the VM tests).
const PARTIAL = new Set(['@prisma/studio-core', '@prisma/dev'])
const CLI_IMPORTS = ['get-port-please', 'pathe', 'proper-lockfile', 'remeda', 'std-env', 'valibot', 'zeptomatch']
const PARTIAL_DROPS = ['@prisma/studio-core/dist/ui', '@prisma/dev/dist/runtime-assets']
const OTHER_DATABASES = /\.(postgresql|mysql|sqlserver|cockroachdb)\./
const DROPPED_FILES = /\.(map|d\.ts|d\.mts|d\.cts)$/

function sizeOf(p) {
  const st = statSync(p, { throwIfNoEntry: false })
  if (!st) return 0
  if (!st.isDirectory()) return st.size
  let total = 0
  for (const e of readdirSync(p)) total += sizeOf(path.join(p, e))
  return total
}
const mb = n => `${(n / 1048576).toFixed(0)} MB`
const before = sizeOf(modulesDir)

// Node's resolution over the lockfile layout: node_modules/<name>, looked up
// from the requiring package's own node_modules up to the root.
function resolve(from, name) {
  let base = from
  for (;;) {
    const candidate = `${base ? `${base}/` : ''}node_modules/${name}`
    if (lock[candidate]) return candidate
    if (!base) return null
    const i = base.lastIndexOf('/node_modules/')
    base = i < 0 ? '' : base.slice(0, i)
  }
}

const reachable = new Set()
const stack = ['', ...CLI_IMPORTS.map(name => `node_modules/${name}`)]
while (stack.length) {
  const p = stack.pop()
  if (reachable.has(p)) continue
  reachable.add(p)
  const e = lock[p]
  if (!e) throw new Error(`${p} is not in the runtime: review this script`)
  if (PARTIAL.has(p.replace(/^node_modules\//, ''))) continue
  const deps = { ...e.dependencies, ...e.optionalDependencies, ...e.peerDependencies }
  for (const name of Object.keys(deps)) {
    const r = resolve(p, name)
    if (r) stack.push(r)
  }
}
for (const name of PARTIAL) {
  if (!reachable.has(`node_modules/${name}`)) throw new Error(`${name} is no longer in the runtime: review this script`)
}

const unused = Object.keys(lock).filter(p => p && !reachable.has(p) && !lock[p].dev)
const removed = []
for (const p of unused) {
  if (unused.some(q => q !== p && p.startsWith(`${q}/`))) continue
  const full = path.join(runtimeDir, p)
  if (!existsSync(full)) continue
  rmSync(full, { recursive: true })
  removed.push(p.replace(/^node_modules\//, ''))
}

function walk(dir, visit) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walk(full, visit)
    else visit(full, e.name)
  }
}
for (const dir of ['@prisma/client/runtime', 'prisma/build']) {
  walk(path.join(modulesDir, dir), (full, name) => {
    if (OTHER_DATABASES.test(name)) rmSync(full)
  })
}
walk(modulesDir, (full, name) => {
  if (DROPPED_FILES.test(name)) rmSync(full)
})
for (const dir of [...PARTIAL_DROPS, '@prisma/studio-core/dist/metafile-esm.json', '@prisma/studio-core/dist/metafile-cjs.json', 'better-sqlite3/deps', 'better-sqlite3/src']) {
  rmSync(path.join(modulesDir, dir), { recursive: true, force: true })
}

console.error(`Pruned the release runtime: ${mb(before)} -> ${mb(sizeOf(modulesDir))}`)
console.error(`Removed ${removed.length} packages only Prisma Studio and prisma dev need: ${removed.join(' ')}`)
