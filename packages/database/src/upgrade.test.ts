import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { upgradeDatabase } from './upgrade'

const migrations = path.resolve('prisma/schema/migrations')
const names = readdirSync(migrations).filter(n => !n.endsWith('.toml')).sort()

/** A database as a release left it: its migrations up to one, and their ledger. */
function make(file: string, upTo: string) {
  const db = new Database(file)
  db.exec('CREATE TABLE "_prisma_migrations" ("id" TEXT PRIMARY KEY NOT NULL, "checksum" TEXT NOT NULL, "finished_at" DATETIME, "migration_name" TEXT NOT NULL, "logs" TEXT, "rolled_back_at" DATETIME, "started_at" DATETIME NOT NULL DEFAULT current_timestamp, "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0)')
  for (const name of names.filter(n => n <= upTo)) {
    const sql = readFileSync(path.join(migrations, name, 'migration.sql'))
    db.exec(sql.toString())
    db.prepare('INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (?, ?, 1, ?, 1)').run(randomUUID(), createHash('sha256').update(sql).digest('hex'), name)
  }
  return db
}
const schema = (db: Database.Database) => db.prepare('SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name').all()

function within(run: (dir: string) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hsi-upgrade-'))
  try { run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

// 0_baseline is what HSI 1.68 left; 20261217 is what 1.104.1 did.
for (const from of ['0_baseline_v1680', '20261217090000_assistant_profiles']) {
  test(`a backup made at ${from} gets the current schema and keeps its rows`, () => within(dir => {
    const old = path.join(dir, 'old.db'), now = path.join(dir, 'now.db')
    const active = make(now, names.at(-1)!)
    const backup = make(old, from)
    backup.exec("INSERT INTO AlertThreshold (id, diskUsageWarningPercent, diskUsageCriticalPercent) VALUES ('default', 70, 85)")
    backup.close()
    assert.deepEqual(upgradeDatabase(old, now, migrations), names.filter(n => n > from))
    const db = new Database(old)
    assert.deepEqual(schema(db), schema(active))
    // A migration that carries data over does so here too.
    assert.deepEqual(db.prepare('SELECT metric, warning, critical FROM MetricThreshold').all(), [{ metric: 'diskUsage', warning: 70, critical: 85 }])
    db.close()
    active.close()
    assert.deepEqual(upgradeDatabase(old, now, migrations), [], 'nothing left to do')
  }))
}

test('a migration file that is not the one that ran changes nothing', () => within(dir => {
  const old = path.join(dir, 'old.db'), now = path.join(dir, 'now.db')
  const active = make(now, names.at(-1)!)
  active.prepare("UPDATE _prisma_migrations SET checksum = 'other' WHERE migration_name = ?").run(names.at(-1)!)
  active.close()
  make(old, '20261217090000_assistant_profiles').close()
  assert.throws(() => upgradeDatabase(old, now, migrations), /not the one this server ran/)
  const db = new Database(old)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'LoginPage'").get(), undefined)
  db.close()
}))
