import assert from 'node:assert/strict'
import './setup'

// First-run setup (#12): the setup session only opens createAdmin, and setup
// ends as soon as an administrator exists.
{
  const { signSetupSession, verifySetupSession, verifyToken: verifyLogin, signToken: signLogin } = await import('../trpc/auth')
  const { setupStatus, checkSetupToken, recordProgress } = await import('../services/setup')
  const setupJwt = signSetupSession()
  assert.doesNotThrow(() => verifySetupSession(setupJwt))
  assert.throws(() => verifyLogin(setupJwt), 'a setup session is not a login')
  assert.throws(() => verifySetupSession(signLogin('u1', true, false, [], false)), 'a login is not a setup session')

  let admins = 0
  const tokenOk = true
  const state: { step: string; skipped: string[] } = { step: 'admin', skipped: [] }
  const deps = {
    adminCount: async () => admins,
    workerVerify: async (t: string) => tokenOk && t === 'good',
    getState: async () => ({ ...state }),
    setState: async (step: string, skipped: string[]) => { state.step = step; state.skipped = skipped },
  }
  assert.deepEqual(await setupStatus(deps), { required: true, step: 'admin' })
  assert.equal(typeof await checkSetupToken(deps, 'good', '10.0.0.9'), 'string')
  await assert.rejects(checkSetupToken(deps, 'bad', '10.0.0.9'), /not valid/)
  // Throttled like the login: five failures from one address.
  for (let i = 0; i < 4; i++) await assert.rejects(checkSetupToken(deps, 'bad', '10.0.0.7'))
  await assert.rejects(checkSetupToken(deps, 'bad', '10.0.0.7'))
  await assert.rejects(checkSetupToken(deps, 'good', '10.0.0.7'), /Too many/i)

  admins = 1 // TestCreateAdminRefusedWhenAdminExists: a token left behind opens nothing
  await assert.rejects(checkSetupToken(deps, 'good', '10.0.0.8'), /already done/)
  const { SETUP_STEPS } = await import('../services/setup')
  assert.deepEqual([...SETUP_STEPS], ['admin', 'identity', 'secure', 'next', 'done'])
  state.step = 'identity'
  assert.deepEqual(await setupStatus(deps, { isAdmin: true }), { required: false, step: 'identity' })
  state.step = 'secure'
  assert.deepEqual(await setupStatus(deps, { isAdmin: true }), { required: false, step: 'secure' })
  state.step = 'identity'
  await recordProgress(deps, 'next', 'identity')
  assert.deepEqual(state, { step: 'next', skipped: ['identity'] })
  await recordProgress(deps, 'done')
  assert.deepEqual(await setupStatus(deps, { isAdmin: true }), { required: false, step: null })
  await assert.rejects(recordProgress(deps, 'bogus' as never), /step/)
}

// createAdmin (#12 review): a setup session only, one administrator only,
// even with two calls at once; non-admins never see the setup step.
{
  const { signSetupSession, signToken: signLogin } = await import('../trpc/auth')
  const { createFirstAdmin, setupStatus } = await import('../services/setup')
  let admins = 0
  const created: string[] = []
  const deps = {
    adminCount: async () => admins,
    workerVerify: async () => true,
    getState: async () => ({ step: 'identity', skipped: [] as string[] }),
    setState: async () => {},
  }
  const create = async (u: { username: string }) => {
    await new Promise(r => setTimeout(r, 20)) // useradd and bcrypt take time
    created.push(u.username); admins++
    return { id: u.username, username: u.username }
  }
  await assert.rejects(createFirstAdmin(deps, create, signLogin('u', true, false, [], false), { username: 'a', password: 'secret1' }), /expired/)
  await assert.rejects(createFirstAdmin(deps, create, 'garbage', { username: 'a', password: 'secret1' }), /expired/)
  const s = signSetupSession()
  const results = await Promise.allSettled([
    createFirstAdmin(deps, create, s, { username: 'alice', password: 'secret1' }),
    createFirstAdmin(deps, create, s, { username: 'bob', password: 'secret1' }),
  ])
  assert.deepEqual(created, ['alice'], 'one administrator, even with two calls at once')
  assert.equal(results.filter(r => r.status === 'rejected').length, 1)
  await assert.rejects(createFirstAdmin(deps, create, signSetupSession(), { username: 'carol', password: 'secret1' }), /already done/)
  // Only an admin resumes the assistant; other accounts go to the dashboard.
  assert.deepEqual(await setupStatus(deps, { isAdmin: false }), { required: false, step: null })
  assert.deepEqual(await setupStatus(deps, { isAdmin: true }), { required: false, step: 'identity' })
}
