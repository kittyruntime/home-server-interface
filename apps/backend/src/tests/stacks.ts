import assert from 'node:assert/strict'
import './setup'

const { observedForStack, stackIssues, stackStatus, STACKS_DIR, removeStackDir, writeStack, stackExists } = await import('../services/containerStacks')

function testStackStatusAggregation() {
  assert.equal(stackStatus([]), 'unknown')
  assert.equal(stackStatus([{ status: 'running' }]), 'running')
  assert.equal(stackStatus([{ status: 'running' }, { status: 'exited' }]), 'running')
  assert.equal(stackStatus([{ status: 'exited' }, { status: 'created' }]), 'stopped')
}
testStackStatusAggregation()

// Each app gets its own containers, whatever their services are called.
function testObservedForStack() {
  const made = (name: string, project: string, service: string, dir = `${STACKS_DIR}/${project}`) => ({ name, status: 'running', labels: {
    'com.docker.compose.project': project, 'com.docker.compose.service': service, 'com.docker.compose.project.config_files': `${dir}/compose.yaml` } as Record<string, string> })
  const plain = (name: string) => ({ name, status: 'running', labels: {} as Record<string, string> })
  const file = 'services:\n  web:\n    image: a\n  db:\n    image: b\n'
  const all = [made('shop-web', 'shop', 'web'), made('shop-db', 'shop', 'db'), made('blog-db', 'blog', 'db'), made('db', 'mine', 'db', '/home/ada/mine'), plain('plex'), made('myapp-db-1', 'myapp', 'db')]
  const names = (name: string, content = file) => observedForStack(all, { name, content }).map(c => c.name)
  assert.deepEqual(names('shop'), ['shop-web', 'shop-db'])
  assert.deepEqual(names('blog'), ['blog-db'])
  assert.deepEqual(names('notes'), [], 'a stopped app takes no other app\'s db')
  assert.deepEqual(names('my.app'), ['myapp-db-1'], 'the project name Compose makes of the folder')
  assert.deepEqual(names('renamed', `name: shop\n${file}`), ['shop-web', 'shop-db'])
  // Imported, not applied yet: still the container it was made from.
  assert.deepEqual(names('plex'), ['plex'])
  assert.deepEqual(names('db'), ['db'])
  assert.deepEqual(names('shop-db'), [], 'never a container of another app')
  const once = made('shop-web-run-1', 'shop', 'web')
  once.labels['com.docker.compose.oneoff'] = 'True'
  assert.deepEqual(observedForStack([all[0]!, once], { name: 'shop', content: file }).map(c => c.name), ['shop-web'])
}
testObservedForStack()

function testStackIssues() {
  const now = Date.parse('2026-12-23T10:00:00Z')
  const kinds = (c: object) => stackIssues([{ name: 'c', status: 'running', ...c }], now).map(i => i.kind)
  assert.deepEqual(kinds({}), [], 'a root worker of an older release says nothing more')
  assert.deepEqual(kinds({ health: 'healthy' }), [])
  assert.deepEqual(kinds({ health: 'starting' }), [])
  assert.deepEqual(kinds({ health: 'unhealthy' }), ['unhealthy'])
  assert.deepEqual(kinds({ status: 'restarting' }), ['restarting'])
  assert.deepEqual(kinds({ restartCount: 5, startedAt: '2026-12-23T09:58:00Z' }), ['restarting'], 'between two crashes')
  assert.deepEqual(kinds({ restartCount: 5, startedAt: '2026-12-23T08:00:00Z' }), [], 'it settled since')
  assert.deepEqual(kinds({ status: 'exited', exitCode: 1 }), ['exited'])
  assert.deepEqual(kinds({ status: 'exited', exitCode: 0 }), [], 'a task that is done')
  assert.deepEqual(kinds({ status: 'exited', exitCode: 143 }), [], 'stopped')
  assert.deepEqual(kinds({ status: 'exited', exitCode: 1, restartPolicy: 'unless-stopped' }), [], 'Docker would have started it again: someone stopped it')
  assert.deepEqual(kinds({ status: 'exited', exitCode: 137, oomKilled: true }), ['memory'])
  assert.deepEqual(kinds({ status: 'created', startError: 'port is already allocated', restartPolicy: 'always' }), ['start'])
  assert.deepEqual(kinds({ status: 'created' }), [])
  assert.equal(stackStatus([{ status: 'restarting' }]), 'running')
}
testStackIssues()

// One app written in a form the forms cannot hold never hides the others.
async function testListKeepsEveryApp() {
  const { listStacks } = await import('../services/containerStacks')
  await writeStack('list-long', 'services:\n  list-long:\n    image: a\n    ports:\n      - { target: 80, published: 8080 }\n      - 81\n')
  await writeStack('list-plain', 'services:\n  list-plain:\n    image: b\n    ports:\n      - "8081:80"\n')
  try {
    const list = (await listStacks()).filter(s => s.name.startsWith('list-'))
    assert.deepEqual(list.map(s => [s.name, s.app?.image ?? null, s.services]), [['list-long', null, ['list-long']], ['list-plain', 'b', ['list-plain']]])
  } finally {
    await removeStackDir('list-long')
    await removeStackDir('list-plain')
  }
}
await testListKeepsEveryApp()

async function testStackFsOpsRejectPathTraversalNames() {
  await assert.rejects(removeStackDir('../escape-test'), /Invalid app name/)
  await assert.rejects(writeStack('../escape-test', 'x'), /Invalid app name/)
  const name = 'stack-roundtrip-ok'
  assert.equal(await stackExists(name), false)
  const hash = await writeStack(name, 'services:\n  app:\n    image: nginx\n')
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(await stackExists(name), true)
  await removeStackDir(name)
  assert.equal(await stackExists(name), false)
}

await testStackFsOpsRejectPathTraversalNames()

async function testFullComposeImportCreatesAndProtectsAnApp() {
  const { containerRouter } = await import('../trpc/routers/container')
  const caller = containerRouter.createCaller({
    user: { userId: 'test-admin', isAdmin: true, isUserManager: false, mustChangePassword: false, capabilities: [] },
    prisma: { auditLog: { create: async () => ({}) } },
    req: { ip: '127.0.0.1', headers: {} },
    audit: {},
  } as any)
  const content = [
    'services:',
    '  web:',
    '    image: nginx',
    '    depends_on:',
    '      - db',
    '  db:',
    '    image: postgres',
    'networks:',
    '  frontend: {}',
    'volumes:',
    '  data: {}',
  ].join('\n')
  assert.deepEqual(await caller.app.importCompose({ name: 'full-compose', content }), {
    name: 'full-compose', services: ['web', 'db'],
  })
  assert.equal(await stackExists('full-compose'), true)
  await assert.rejects(
    caller.app.importCompose({ name: 'full-compose', content }),
    (e: any) => e.code === 'CONFLICT',
  )
  await assert.rejects(
    caller.app.importCompose({ name: 'empty-compose', content: 'services: {}' }),
    (e: any) => e.code === 'BAD_REQUEST' && /at least one service/i.test(e.message),
  )
}

await testFullComposeImportCreatesAndProtectsAnApp()

// getStack reads only the app asked for, and only an app directory's name.
{
  const { getStack } = await import('../services/containerStacks')
  const one = await getStack('full-compose')
  assert.deepEqual([one.name, one.services], ['full-compose', ['web', 'db']])
  for (const name of ['missing', '', '.hidden', '../full-compose', 'a/b']) {
    await assert.rejects(getStack(name), (e: any) => e.code === 'NOT_FOUND', name)
  }
}
