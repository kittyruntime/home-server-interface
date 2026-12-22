import assert from 'node:assert/strict'
import './setup'

const { join } = await import('node:path')
const { tmpdir } = await import('node:os')

// hsi.toml: audit log retention, a year by default, 0 for forever.
{
  const { parseHsiConfig, loadHsiConfig } = await import('../services/hsi-config')
  const { purgeAuditLog } = await import('../services/audit-retention')
  assert.equal(parseHsiConfig('').config.audit.retentionDays, 365)
  assert.equal(parseHsiConfig('[audit]\nretention_days = 90\n').config.audit.retentionDays, 90)
  assert.equal(parseHsiConfig('[audit]\nretention_days = 0\n').config.audit.retentionDays, 0)
  for (const bad of ['[audit]\nretention_days = -1', '[audit]\nretention_days = 1.5', '[audit]\nretention_days = "90"', 'audit = 3', 'not toml [']) {
    const r = parseHsiConfig(bad)
    assert.equal(r.config.audit.retentionDays, 365, bad)
    assert.equal(r.warnings.length, 1, bad)
  }
  assert.equal((await loadHsiConfig(join(tmpdir(), 'hsi-no-such-config.toml'))).audit.retentionDays, 365)

  const cutoffs: Date[] = []
  const db = { auditLog: { deleteMany: async ({ where }: any) => { cutoffs.push(where.createdAt.lt); return { count: 4 } } } } as any
  const now = new Date('2026-11-02T12:00:00Z')
  assert.equal(await purgeAuditLog(db, 365, now), 4)
  assert.equal(cutoffs[0]!.toISOString(), '2025-11-02T12:00:00.000Z')
  assert.equal(await purgeAuditLog(db, 0, now), 0, '0 keeps everything')
  assert.equal(cutoffs.length, 1)
}
