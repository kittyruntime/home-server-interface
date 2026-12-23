import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

type Ledger = { migration_name: string; checksum: string }

const applied = (db: Database.Database): Ledger[] | null => {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_prisma_migrations'").get()) return null
  return db.prepare('SELECT * FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name').all() as Ledger[]
}

/**
 * Brings an older database (a backup) to the schema of the one in use, with
 * the migrations that one went through since: the same files, checked against
 * the ledger, all of them or none. Returns the names of those it ran.
 */
export function upgradeDatabase(file: string, activeFile: string, migrationsDir: string): string[] {
  const active = new Database(activeFile, { readonly: true, fileMustExist: true })
  const old = new Database(file, { fileMustExist: true })
  try {
    const wanted = applied(active), has = applied(old)
    // Without a ledger, the database predates versioned migrations.
    if (!wanted || !has) return []
    const known = new Set(has.map(m => m.migration_name))
    const missing = wanted.filter(m => !known.has(m.migration_name))
    if (!missing.length) return []
    const scripts = missing.map(m => {
      const sql = readFileSync(path.join(migrationsDir, m.migration_name, 'migration.sql'))
      if (createHash('sha256').update(sql).digest('hex') !== m.checksum) throw new Error(`The migration ${m.migration_name} is not the one this server ran`)
      return sql.toString('utf8')
    })
    // As Prisma does: a table made again must not take its rows' children away.
    old.pragma('foreign_keys = OFF')
    old.transaction(() => {
      scripts.forEach((sql, i) => {
        old.exec(sql)
        const row = missing[i]! as unknown as Record<string, unknown>
        const columns = Object.keys(row)
        old.prepare(`INSERT INTO _prisma_migrations (${columns.map(c => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row))
      })
    })()
    return missing.map(m => m.migration_name)
  } finally {
    old.close()
    active.close()
  }
}
