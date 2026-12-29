import { test } from 'node:test'
import assert from 'node:assert/strict'
import { niceMax, pushSample, sortProcesses, matchesProcess, groupProcesses, rankGroups, climbers, shareOf, shortList } from '../src/lib/perf-math.ts'

test('the chart scale rounds up to a readable value', () => {
  assert.equal(niceMax([0, 0]), 1024, 'an idle rate still gets a scale')
  assert.equal(niceMax([3_000]), 5_000)
  assert.equal(niceMax([12_000_000]), 20_000_000)
  assert.equal(niceMax([999]), 1024, 'never below the floor')
  assert.equal(niceMax([150_000_000]), 200_000_000)
  assert.equal(niceMax([7], 1), 10)
})

test('history keeps the last samples only', () => {
  const h: number[] = []
  for (let i = 0; i < 65; i++) pushSample(h, i, 60)
  assert.equal(h.length, 60)
  assert.equal(h[0], 5)
  assert.equal(h[59], 64)
})

const p = (pid: number, name: string, cpu: number, rss: number, user = 'root', cmd = '') =>
  ({ pid, name, cpu, rss, user, cmd, readBps: 0, writeBps: 0 })

test('processes sort by any column, ties by pid', () => {
  const list = [p(3, 'b', 5, 10), p(1, 'a', 5, 30), p(2, 'C', 9, 20)]
  assert.deepEqual(sortProcesses(list, 'cpu', 'desc').map(x => x.pid), [2, 1, 3])
  assert.deepEqual(sortProcesses(list, 'name', 'asc').map(x => x.pid), [1, 3, 2], 'names ignore case')
  assert.deepEqual(sortProcesses(list, 'rss', 'asc').map(x => x.pid), [3, 2, 1])
  assert.deepEqual(list.map(x => x.pid), [3, 1, 2], 'the input is left alone')
})

test('search matches name, command, user or pid', () => {
  const x = p(812, 'smbd', 0, 0, 'camille', '/usr/sbin/smbd --foreground')
  assert.ok(matchesProcess(x, 'SMB'))
  assert.ok(matchesProcess(x, 'foreground'))
  assert.ok(matchesProcess(x, 'cami'))
  assert.ok(matchesProcess(x, '812'))
  assert.ok(matchesProcess(x, '  '))
  assert.ok(!matchesProcess(x, 'nginx'))
})

test('readable uptime, rate and clock speed', async () => {
  const { fmtUptime, fmtRate, fmtGhz } = await import('../src/lib/perf-math.ts')
  // Days named, not a fourth colon field: 4:03:12:05 reads as a time.
  assert.equal(fmtUptime(4 * 86400 + 3 * 3600 + 12 * 60 + 5), '4 d 03:12:05')
  assert.equal(fmtUptime(4 * 86400 + 5, 'j'), '4 j 00:00:05')
  assert.equal(fmtUptime(59), '00:00:59')
  assert.equal(fmtRate(0), '0 B/s')
  assert.equal(fmtRate(1536), '1.5 KB/s')
  assert.equal(fmtGhz(2400), '2.40 GHz')
  assert.equal(fmtGhz(0), '-')
})

test('a rate scale lands on round binary units', async () => {
  const { niceBytes } = await import('../src/lib/perf-math.ts')
  const MB = 1024 ** 2
  assert.equal(niceBytes([0]), 1024, 'an idle link still gets a scale')
  assert.equal(niceBytes([9.6 * MB]), 10 * MB)
  assert.equal(niceBytes([40 * MB, 3 * MB]), 50 * MB)
  assert.equal(niceBytes([700 * 1024]), 1000 * 1024)
  assert.equal(niceBytes([1.5 * 1024 ** 3]), 2 * 1024 ** 3)
})

const proc = (pid: number, kind: string, owner: string, cpu: number, rss: number, disk = 0) =>
  ({ pid, name: `p${pid}`, user: 'root', cmd: '', kind, owner, cpu, rss, readBps: disk, writeBps: 0 })

test('groupProcesses adds up each owner', () => {
  const groups = groupProcesses([proc(1, 'system', '', 1, 100), proc(2, 'app', 'jellyfin', 10, 300, 50), proc(3, 'app', 'jellyfin', 5, 200), proc(4, 'user', 'camille', 0, 10)])
  const jf = groups.find(g => g.key === 'app:jellyfin')!
  assert.equal(groups.length, 3)
  assert.equal(jf.cpu, 15)
  assert.equal(jf.rss, 500)
  assert.equal(jf.disk, 50)
  assert.deepEqual(jf.procs.map(p => p.pid), [2, 3])
})

test('rankGroups keeps the previous order between near values', () => {
  const a = { key: 'a', cpu: 10.1, rss: 0, disk: 0 }
  const b = { key: 'b', cpu: 10.2, rss: 0, disk: 0 }
  const c = { key: 'c', cpu: 30, rss: 0, disk: 0 }
  assert.deepEqual(rankGroups([a, b, c], 'cpu', ['a', 'b']).map(g => g.key), ['c', 'a', 'b'], 'a and b round to the same step')
  assert.deepEqual(rankGroups([a, b, c], 'cpu', []).map(g => g.key), ['c', 'a', 'b'], 'then by key')
  assert.deepEqual(rankGroups([a, { ...b, cpu: 11 }], 'cpu', ['a', 'b']).map(g => g.key), ['b', 'a'], 'a clear lead overtakes')
})

test('climbers lists the keys that moved up', () => {
  assert.deepEqual(climbers(['a', 'b', 'c'], ['c', 'a', 'b']), ['c'])
  assert.deepEqual(climbers([], ['a', 'b']), [], 'nothing climbs on the first ranking')
  assert.deepEqual(climbers(['a'], ['b', 'a']), [], 'a newcomer is not a climber')
})

test('shareOf measures CPU and memory against the whole server', () => {
  const GB = 1024 ** 3
  assert.equal(shareOf('cpu', 0.3, 0.3, 8 * GB), 0.3, 'a quiet server has short bars, even for its busiest owner')
  assert.equal(shareOf('cpu', 140, 140, null), 100)
  assert.equal(shareOf('rss', 2 * GB, 2 * GB, 8 * GB), 25)
  assert.equal(shareOf('rss', 2 * GB, 2 * GB, null), 0, 'no bar until the size of the memory is known')
  assert.equal(shareOf('disk', 50, 200, 8 * GB), 25, 'a disk has no known limit: against the busiest')
  assert.equal(shareOf('disk', 0, 0, null), 0)
})

test('shortList keeps the first rows and the picked one', () => {
  const keys = Array.from({ length: 12 }, (_, i) => `p${i}`)
  const id = (k: string) => k
  assert.deepEqual(shortList(keys, 5, null, id), { shown: keys.slice(0, 5), hidden: 7 })
  assert.deepEqual(shortList(keys, 5, 'p9', id), { shown: [...keys.slice(0, 5), 'p9'], hidden: 6 }, 'a picked process stays in sight')
  assert.deepEqual(shortList(keys, 5, 'p2', id).hidden, 7)
  assert.deepEqual(shortList(keys.slice(0, 7), 5, null, id), { shown: keys.slice(0, 7), hidden: 0 }, 'no button for one or two rows')
})
