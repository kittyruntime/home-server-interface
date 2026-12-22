import assert from 'node:assert/strict'
import './setup'

const { stackStatus, removeStackDir, writeStack, stackExists } = await import('../services/containerStacks')

function testStackStatusAggregation() {
  assert.equal(stackStatus([]), 'unknown')
  assert.equal(stackStatus([{ status: 'running' }]), 'running')
  assert.equal(stackStatus([{ status: 'running' }, { status: 'exited' }]), 'running')
  assert.equal(stackStatus([{ status: 'exited' }, { status: 'created' }]), 'stopped')
}
testStackStatusAggregation()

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
