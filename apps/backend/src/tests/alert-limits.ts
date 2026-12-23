import assert from 'node:assert/strict'
import './setup'

const { levelOf, thresholdMessage, zRules } = await import('../services/metric-rules')
const { History, inTurn, outcomeOf, processorTemp, readingsOf } = await import('../services/metric-watch')
const { alertRouter } = await import('../trpc/routers/alert')

const rule = { metric: 'cpu' as const, warning: 80, critical: 95, minutes: 5 }

// A limit counts when it is passed the whole time, and until it no longer is at all.
assert.equal(levelOf([81, 90, 85], rule, undefined), 'warning')
assert.equal(levelOf([81, 60, 85], rule, undefined), null, 'a peak is no alert')
assert.equal(levelOf([81, 60, 60], rule, 'warning'), 'warning', 'still wavering')
assert.equal(levelOf([60, 60, 60], rule, 'warning'), null)
assert.equal(levelOf([96, 97], rule, 'warning'), 'critical')
assert.equal(levelOf([96, 90], rule, 'critical'), 'critical')
assert.equal(levelOf([90, 90], rule, 'critical'), 'warning')
assert.equal(levelOf([96], { warning: null, critical: 95 }, undefined), 'critical')
assert.equal(levelOf([90], { warning: null, critical: 95 }, undefined), null)
assert.equal(levelOf([], rule, 'critical'), null)

assert.equal(thresholdMessage(rule, 'warning', 84.4), 'CPU: 84% for 5 minutes (warning, threshold 80%)')
assert.equal(thresholdMessage({ metric: 'diskTemp', warning: 50, critical: null, minutes: 5 }, 'warning', 51.3), 'Temperature: 51 \u00b0C (warning, threshold 50 \u00b0C)')

// Readings of the last minutes, and nothing while too few are known.
const h = new History(), min = 60_000
for (let i = 0; i < 4; i++) h.add('cpu', [{ target: 'cpu', value: 90 + i }], i * min)
assert.equal(h.window('cpu', 'cpu', 5, 3 * min), null)
h.add('cpu', [{ target: 'cpu', value: 99 }], 4 * min)
assert.deepEqual(h.window('cpu', 'cpu', 5, 4 * min), [90, 91, 92, 93, 99])
assert.deepEqual(h.window('cpu', 'cpu', 1, 4 * min), [99])
h.add('cpu', [{ target: 'cpu', value: 99 }], 40 * min)
assert.equal(h.window('cpu', 'cpu', 5, 40 * min), null, 'the server slept in between')

// Each target has its own alert; one that is gone closes, one that is only silent does not.
const temps = { metric: 'diskTemp' as const, warning: 50, critical: null, minutes: 5 }
const open = [{ target: 'sdb', severity: 'warning' }, { target: 'sdc', severity: 'warning' }]
const out = outcomeOf(temps, [{ target: 'sda', value: 55 }], () => [55], open, ['sda', 'sdb'])
assert.deepEqual([out.found.map(f => f.target), out.checked], [['sda'], ['sda', 'sdc']])
assert.deepEqual(outcomeOf(rule, [{ target: 'cpu', value: 99 }], () => null, []).checked, [], 'not watched for long enough')

assert.equal(processorTemp([{ chip: 'nvme', label: 'x', kind: 'temp', value: 70 }]), null)
assert.equal(processorTemp([{ chip: 'coretemp', label: 'a', kind: 'temp', value: 50 }, { chip: 'coretemp', label: 'b', kind: 'temp', value: 61 }, { chip: 'coretemp', label: 'f', kind: 'fan', value: 900 }]), 61)
assert.deepEqual(readingsOf({ at: 0, cpu: 5, memory: 40, ports: [{ name: 'eth0', bps: 3 * 1024 * 1024 }] }, null),
  { cpu: [{ target: 'cpu', value: 5 }], memory: [{ target: 'memory', value: 40 }], network: [{ target: 'eth0', value: 3 }] })

// Looks never overlap, and one that fails does not stop the next.
{
  const seen: string[] = []
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
  void inTurn(async () => { seen.push('slow in'); await wait(20); seen.push('slow out') })
  void inTurn(async () => { throw new Error('expected by the test') })
  await inTurn(async () => { seen.push('next') })
  assert.deepEqual(seen, ['slow in', 'slow out', 'next'])
}

for (const bad of [{ warning: null, critical: null }, { warning: 90, critical: 80 }, { warning: 80, critical: 80 }, { warning: 0 }, { critical: 101 }, { minutes: 7 }, { metric: 'fan' }])
  assert.equal(zRules.safeParse([{ ...rule, ...bad }]).success, false, JSON.stringify(bad))
assert.equal(zRules.safeParse([rule, rule]).success, false, 'twice the same')
assert.equal(zRules.safeParse([{ ...rule, critical: null }, { ...temps }]).success, true)
assert.equal(zRules.safeParse([]).success, true)

const caller = alertRouter.createCaller({ audit: {}, user: { userId: 'b', isAdmin: false, capabilities: ['storage'] }, prisma: { auditLog: { create: async () => ({}) } }, req: { ip: '127.0.0.1', headers: {} } } as any)
await assert.rejects(() => caller.setLimits([]), (e: any) => e.code === 'FORBIDDEN')
await assert.rejects(() => caller.limits(), (e: any) => e.code === 'FORBIDDEN')
