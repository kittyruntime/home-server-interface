import assert from 'node:assert/strict'
import './setup'

const { mkdtemp, mkdir, readdir, rm, utimes, writeFile } = await import('node:fs/promises')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const { sweepThumbnails, thumbnail } = await import('../services/thumbnails')

const dir = await mkdtemp(join(tmpdir(), 'hsi-thumbs-'))
try {
  let made = 0
  let file: { type: string; size: number | null; mtime: string; version: string } = { type: 'file', size: 10, version: '1:7:100.0', mtime: '2019-07-14T12:30:00Z' }
  let refuse: Error | null = null
  let picture = Buffer.from('jpeg')
  let swapped: string | null = null
  const deps = {
    dir,
    readable: async () => { if (refuse) throw refuse; return file },
    make: async () => { made++; await new Promise(r => setTimeout(r, 5)); return { data: picture, duration: 61.5, version: swapped ?? file.version } },
  }
  const ask = { path: '/srv/photos/a.jpg', size: 256 as const, linuxUsername: 'lea', allowedRoot: '/srv/photos' }

  const both = await Promise.all([thumbnail(ask, deps), thumbnail(ask, deps)])
  assert.equal(made, 1, 'asked for twice at once, made once')
  assert.deepEqual([both[1].data.toString(), both[1].duration], ['jpeg', 61.5])
  assert.deepEqual([(await thumbnail(ask, deps)).data.toString(), (await thumbnail(ask, deps)).duration, made], ['jpeg', 61.5, 1], 'then kept')
  await thumbnail({ ...ask, size: 512 }, deps)
  assert.equal(made, 2, 'each size is its own')
  file = { ...file, mtime: '2020-01-01T00:00:00Z' }
  await thumbnail(ask, deps)
  assert.equal(made, 3, 'a changed file is made again')

  file = { ...file, version: '1:8:200.0' }
  await thumbnail(ask, deps)
  assert.equal(made, 4, 'another file of the same date and size is not served the thumbnail of the first')

  file = { ...file, version: '1:9:300.0' }
  swapped = '1:10:300.0'
  const refused = await Promise.allSettled([thumbnail(ask, deps), thumbnail(ask, deps)])
  assert.deepEqual(refused.map(r => r.status), ['rejected', 'rejected'], 'a file swapped meanwhile is not shared')
  swapped = null
  await thumbnail(ask, deps)
  assert.equal(made, 6, 'nor kept')

  refuse = Object.assign(new Error('no'), { code: 'EACCES' })
  await assert.rejects(() => thumbnail(ask, deps), (e: any) => e.code === 'EACCES', 'a kept one is not for who may no longer read the file')
  refuse = null

  picture = Buffer.alloc(0)
  const bare = { ...ask, path: '/srv/photos/song.mp3' }
  assert.equal((await thumbnail(bare, deps)).data.length, 0)
  await thumbnail(bare, deps)
  assert.equal(made, 7, 'no picture is remembered too')
  file = { type: 'dir', size: null, mtime: file.mtime, version: '' }
  assert.equal((await thumbnail({ ...ask, path: '/srv/photos' }, deps)).data.length, 0)
  assert.equal(made, 7)

  // The sweep takes what served longest ago.
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'aa'), { recursive: true })
  for (let i = 0; i < 10; i++) {
    await writeFile(join(dir, 'aa', String(i)), Buffer.alloc(100))
    await utimes(join(dir, 'aa', String(i)), new Date(1e12 + i * 1000), new Date(1e12 + i * 1000))
  }
  assert.equal(await sweepThumbnails(dir, 1000), 0)
  assert.equal(await sweepThumbnails(dir, 500), 6)
  assert.deepEqual((await readdir(join(dir, 'aa'))).sort(), ['6', '7', '8', '9'])
} finally {
  await rm(dir, { recursive: true, force: true })
}

{
  const { uploadTime } = await import('../routes/files')
  const now = Date.UTC(2026, 11, 22)
  assert.equal(uploadTime('1563107400000', now), 1563107400000)
  for (const bad of [undefined, '', '0', '-5', 'x', '1.5', String(now + 2 * 86_400_000)]) assert.equal(uploadTime(bad, now), undefined, String(bad))
}
