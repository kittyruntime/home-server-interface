import { z } from 'zod'
import { adminProcedure, router, storageProcedure } from '../index'
import { dispatchEvent, type Severity } from '../../services/notifications'
import { readRules, saveRules, zRules } from '../../services/metric-rules'
import { currentReadings, limitsChanged } from '../../services/metric-watch'

type AlertRow = { source: string; target: string; message: string; severity: string }

// Manual clearing removes the alert and notifies rules like an automatic clear.
// If the condition is still true, the next sampler run (every 5 minutes)
// raises it again: clearing is for stale alerts, not for silencing real ones.
async function clearAlerts(rows: AlertRow[], deleteRows: () => Promise<unknown>) {
  await deleteRows()
  const time = new Date().toISOString()
  for (const a of rows) {
    void dispatchEvent({
      type: 'alert.cleared', severity: a.severity as Severity, source: a.source, target: a.target,
      message: `${a.message} (cleared manually)`, time,
    })
  }
  return { cleared: rows.length }
}

export const alertRouter = router({
  list: storageProcedure.query(({ ctx }) => ctx.prisma.alert.findMany()),

  clear: storageProcedure
    .input(z.object({ id: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const rows = await ctx.prisma.alert.findMany({ where: { id: input.id } })
      return clearAlerts(rows, () => ctx.prisma.alert.deleteMany({ where: { id: input.id } }))
    }),

  clearAll: storageProcedure.mutation(async ({ ctx }) => {
    const rows = await ctx.prisma.alert.findMany()
    return clearAlerts(rows, () => ctx.prisma.alert.deleteMany({ where: { id: { in: rows.map(r => r.id) } } }))
  }),

  // The limits set on the server's readings; a metric without one is not listed.
  limits: adminProcedure.query(() => readRules()),

  // What each metric reads now, to choose a limit knowing it.
  readings: adminProcedure.query(() => currentReadings()),

  setLimits: adminProcedure.input(zRules).mutation(async ({ input }) => {
    await saveRules(input)
    void limitsChanged()
    return readRules()
  }),
})
