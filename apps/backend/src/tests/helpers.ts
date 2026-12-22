// Stand-ins several test files share.

export function memoryStore(connectors: Record<string, { enabled: boolean; rateLimitPerMinute: number }>) {
  type Row = { id: string; connectorId: string; status: string; attempts: number; nextAttemptAt: Date; event: string; error: string; sentAt: Date | null; at: Date }
  const rows: Row[] = []
  let seq = 0
  const store: import('../services/notification-queue').DeliveryStore = {
    async resetSending() { let n = 0; for (const r of rows) if (r.status === 'sending') { r.status = 'pending'; n++ } return n },
    async due(now, limit) {
      return rows.filter(r => r.status === 'pending' && r.nextAttemptAt <= now)
        .sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, limit)
        .map(r => ({ id: r.id, connectorId: r.connectorId, attempts: r.attempts, event: r.event }))
    },
    async connector(id) { return connectors[id] ?? null },
    async sentSince(id, since) { return rows.filter(r => r.connectorId === id && r.status === 'sent' && r.sentAt && r.sentAt > since).map(r => r.sentAt!) },
    async update(id, patch) { Object.assign(rows.find(r => r.id === id)!, patch) },
    async insertPending(list) { for (const l of list) rows.push({ id: `r${seq++}`, connectorId: l.connectorId, status: 'pending', attempts: 0, nextAttemptAt: l.now, event: l.event, error: '', sentAt: null, at: new Date(l.now.getTime() + seq) }) },
    async oldestPending(count) { return rows.filter(r => r.status === 'pending').sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, count).map(r => r.id) },
    async countPending() { return rows.filter(r => r.status === 'pending').length },
    async prune() {},
  }
  return { store, rows }
}
