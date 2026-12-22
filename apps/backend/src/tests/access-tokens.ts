import assert from 'node:assert/strict'
import './setup'

const { signToken } = await import('../trpc/auth')

// Access tokens and the MCP endpoint (#138): a token narrows its user's rights,
// never reaches tokens, passwords or setup, and every action it makes is
// recorded as coming from an assistant.
{
  const t = await import('../services/api-tokens')
  const { secret, hash, prefix } = t.newTokenSecret()
  assert.ok(secret.startsWith('hsi_pat_') && secret.length > 40, 'a token is long and recognisable')
  assert.equal(hash, t.hashToken(secret))
  assert.ok(secret.startsWith(prefix) && prefix.length === 12, 'only the start of the secret is kept for the list')
  assert.deepEqual(t.parseScopes('["files:read","root:all","apps:write"]'), ['files:read', 'apps:write'], 'unknown scopes are dropped')
  assert.deepEqual(t.parseScopes('not json'), [])
  assert.ok(t.DEFAULT_SCOPES.every(s => s.endsWith(':read')), 'a new token is read-only by default')
  const now = new Date('2026-10-29T12:00:00Z')
  assert.ok(t.tokenUsable({ revokedAt: null, expiresAt: null }, now))
  assert.ok(!t.tokenUsable({ revokedAt: now, expiresAt: null }, now), 'a revoked token stops at once')
  assert.ok(!t.tokenUsable({ revokedAt: null, expiresAt: new Date('2026-10-29T11:59:59Z') }, now), 'an expired token stops')
  assert.equal(await t.authenticateApiToken('Bearer eyJhbGciOi.session.jwt'), null, 'a session JWT is not an access token')
  assert.equal(await t.authenticateApiToken(undefined), null)

  const { router, protectedProcedure, closedToApiTokens } = await import('../trpc/index')
  for (const p of ['apiToken.create', 'apiToken.revoke', 'user.changePassword', 'auth.logout', 'setup.createAdmin']) {
    assert.ok(closedToApiTokens(p), `${p} is closed to tokens`)
  }
  assert.ok(!closedToApiTokens('fs.list') && !closedToApiTokens('user.list'))
  const logged: Array<Record<string, unknown>> = []
  const r = router({
    apiToken: router({ create: protectedProcedure.mutation(() => 'made') }),
    fs: router({ mkdir: protectedProcedure.input((v: unknown) => v as { path: string }).mutation(() => 'done') }),
  })
  const ctx = (apiToken: { id: string; scopes: string[] } | null) => ({
    user: { userId: 'u1', isAdmin: true }, via: apiToken ? 'mcp' : 'dashboard', apiToken, audit: {},
    prisma: { auditLog: { create: async ({ data }: { data: Record<string, unknown> }) => { logged.push(data); return {} } } },
    req: { ip: '127.0.0.1', headers: {} },
  }) as any
  await assert.rejects(() => r.createCaller(ctx({ id: 'tok1', scopes: [] })).apiToken.create(), (e: any) => e.code === 'FORBIDDEN', 'a token cannot make tokens')
  assert.equal(await r.createCaller(ctx(null)).apiToken.create(), 'made', 'a signed-in session can')
  await r.createCaller(ctx({ id: 'tok1', scopes: ['files:write'] })).fs.mkdir({ path: '/srv/a' })
  await new Promise(res => setImmediate(res))
  const entry = logged.find(l => l.action === 'fs.mkdir')
  assert.equal(entry?.via, 'mcp', 'the audit log says the action came from an assistant')
  assert.equal(entry?.tokenId, 'tok1', 'and with which token')

  const tools = await import('../mcp/tools')
  const user = (scopes: string[], over: object = {}) => ({
    userId: 'u1', jti: 'pat:x', isAdmin: false, isUserManager: false, mustChangePassword: false, capabilities: [] as string[],
    apiToken: { id: 'x', scopes }, ...over,
  }) as any
  const byName = (n: string) => tools.READ_TOOLS.find(x => x.name === n)!
  assert.ok(tools.toolAllowed(byName('list_files'), user(['files:read'])))
  assert.ok(!tools.toolAllowed(byName('list_files'), user(['apps:read'])), 'no scope, no tool')
  assert.ok(!tools.toolAllowed(byName('list_apps'), user(['apps:read'])), 'an admin tool is hidden from a user')
  assert.ok(tools.toolAllowed(byName('list_apps'), user(['apps:read'], { isAdmin: true })))
  assert.ok(tools.toolAllowed(byName('storage_overview'), user(['storage:read'], { capabilities: ['storage'] })), 'the storage capability opens storage tools')
  assert.equal(new Set(tools.READ_TOOLS.map(x => x.name)).size, tools.READ_TOOLS.length, 'tool names are unique')
  assert.ok(tools.READ_TOOLS.every(x => x.scope?.endsWith(':read')), 'read tools need read scopes only')
  const cut = tools.truncateText('x'.repeat(10), 4)
  assert.deepEqual(cut, { content: 'xxxx', truncated: true, totalChars: 10 })
  const shown = tools.appForAssistant({
    rawYaml: 'services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: s3cret\n',
    services: [{ name: 'db', environment: [{ key: 'POSTGRES_PASSWORD', value: 's3cret' }, { key: 'TZ', value: 'UTC' }] }],
  })
  assert.ok(!JSON.stringify(shown).includes('s3cret'), "an app's secrets never reach the assistant")
  assert.ok(JSON.stringify(shown).includes('UTC'))
  // Shaped like listStacks(): secrets can sit in the app's settings, unknown
  // compose fields and Docker's view as well.
  const stack = tools.appForAssistant({
    name: 'db', rawYaml: 'services:\n  db:\n    environment:\n      - API_TOKEN=t0ken\n',
    app: { envs: [{ key: 'DB_PASSWORD', value: 'hunter2' }], secretKey: 'k3y' },
    unknownFields: { 'x-hsi': { password: 'pw1' } },
    observed: [{ name: 'db', env: [{ key: 'SMTP_PASS', value: 'pw2' }] }],
    services: [],
  })
  for (const leak of ['t0ken', 'hunter2', 'k3y', 'pw1', 'pw2']) {
    assert.ok(!JSON.stringify(stack).includes(leak), `${leak} is masked everywhere in an app`)
  }
  assert.equal(stack.name, 'db')

  const Fastify = (await import('fastify')).default
  const rateLimit = (await import('@fastify/rate-limit')).default
  const { mcpRoutes } = await import('../mcp/route')
  const app = Fastify()
  await app.register(rateLimit, { max: 2000, timeWindow: '1 minute' })
  await app.register(mcpRoutes)
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
  const anon = await app.inject({ method: 'POST', url: '/mcp', payload: init })
  assert.equal(anon.statusCode, 401, 'no token, no MCP')
  assert.match(String(anon.headers['www-authenticate']), /^Bearer/)
  const jwt = await app.inject({ method: 'POST', url: '/mcp', payload: init, headers: { authorization: 'Bearer ' + signToken('u1', true, true, [], false) } })
  assert.equal(jwt.statusCode, 401, 'a dashboard session is not accepted on /mcp')
  assert.equal((await app.inject({ method: 'GET', url: '/mcp' })).statusCode, 405)
  await app.close()

  // Changes (#138): reversible ones run, the rest is queued for approval, and
  // a plan is queued only as it was previewed.
  const w = await import('../mcp/write-tools')
  const aa = await import('../services/agent-actions')
  const all = [...tools.READ_TOOLS, ...w.WRITE_TOOLS, w.CHECK_TOOL]
  assert.equal(new Set(all.map(x => x.name)).size, all.length, 'every MCP tool has its own name')
  assert.ok(w.WRITE_TOOLS.every(x => x.scope?.endsWith(':write')), 'changing tools need a change scope')
  assert.ok(closedToApiTokens('agentAction.approve'), 'an assistant never approves its own requests')
  const queued: Array<Record<string, any>> = []
  const fakeCtx = (caller: object, scopes = ['files:write', 'apps:write', 'storage:write', 'users:write']) => ({
    caller, user: user(scopes, { isAdmin: true }), auditRead: () => {},
    queue: async (c: Record<string, any>) => { queued.push(c); return { requestId: 'r1', status: 'pending' as const, message: '' } },
    checkRequest: async () => null,
  }) as any
  const tw = (n: string) => w.WRITE_TOOLS.find(x => x.name === n)!
  const stamp = { type: 'file', size: 3, mtime: '2026-10-29T10:00:00Z', ctime: '2026-10-29T10:00:00Z', uid: 1000 }
  const files = { fs: { stat: async ({ path }: { path: string }) => ({ path, ...stamp }) } }
  const del = await tw('delete_files').run({ paths: ['/srv/a/x.txt'], reason: 'duplicate' } as never, fakeCtx(files)) as any
  assert.equal(del.status, 'pending', 'a deletion waits for approval')
  assert.equal(queued.at(-1)!.procedure, 'fs.delete')
  assert.ok(queued.at(-1)!.destructive)
  assert.ok(aa.isQueueable('fs.delete') && !aa.isQueueable('fs.chmod') && !aa.isQueueable('update.rebootHost'), 'only listed procedures can be queued')
  // Approved as previewed: another object put at the path since (a rename
  // updates its ctime) is not deleted, and nothing is.
  const deleted: string[] = []
  const later = (ctime: string) => ({ fs: { stat: async () => ({ ...stamp, ctime }), delete: async ({ path }: { path: string }) => { deleted.push(path); return { jobId: 'j' } } } }) as any
  await assert.rejects(() => aa.APPROVAL_PROCEDURES['fs.delete'](later('2026-10-29T11:00:00Z'), queued.at(-1)!.input),
    (e: any) => e.code === 'CONFLICT', 'a path that changed since the request is not deleted')
  assert.deepEqual(deleted, [])
  await aa.APPROVAL_PROCEDURES['fs.delete'](later(stamp.ctime), queued.at(-1)!.input)
  assert.deepEqual(deleted, ['/srv/a/x.txt'], 'an unchanged path is deleted once approved')
  await assert.rejects(() => tw('write_text_file').run({ path: '/srv/a/x.txt', content: 'y'.repeat(aa.MAX_OVERWRITE_CHARS + 1), overwrite: true } as never, fakeCtx(files)),
    (e: any) => e.code === 'BAD_REQUEST', 'a replacement too long to read in full is not queued')
  await assert.rejects(() => tw('write_text_file').run({ path: '/srv/a/x.txt', content: 'new', overwrite: false } as never, fakeCtx(files)),
    (e: any) => e.code === 'CONFLICT', 'an existing file is not replaced without asking')
  await tw('write_text_file').run({ path: '/srv/a/x.txt', content: 'new', overwrite: true } as never, fakeCtx(files))
  assert.equal(queued.at(-1)!.procedure, 'fs.writeText', 'replacing a file waits for approval')
  assert.equal(queued.at(-1)!.preview.content, 'new', 'the whole new content is shown for approval')
  const apps = { apps: { plan: async () => ({ steps: [{ summary: 'remove', destructive: true }], fingerprint: 'fp-now' }) } }
  await assert.rejects(() => tw('request_app_change').run({ op: 'app.remove', input: { name: 'web' }, fingerprint: 'fp-old' } as never, fakeCtx(apps)),
    (e: any) => e.code === 'CONFLICT', 'a plan that changed since its preview is not queued')
  await tw('request_app_change').run({ op: 'app.remove', input: { name: 'web' }, fingerprint: 'fp-now' } as never, fakeCtx(apps))
  assert.deepEqual(queued.at(-1)!.input, { op: 'app.remove', input: { name: 'web' }, fingerprint: 'fp-now' }, 'exactly the previewed plan is queued')
  assert.equal(queued.at(-1)!.procedure, 'apps.execute')
  const storage = { storage: { plan: async () => ({ steps: [], fingerprint: 'f' }) } }
  await assert.rejects(() => tw('preview_storage_change').run({ op: 'network.ipv4', input: {} } as never, fakeCtx(storage, ['storage:write'])),
    (e: any) => e.code === 'FORBIDDEN', 'network settings need the system scope')
  await assert.rejects(() => tw('preview_storage_change').run({ op: 'firewall.apply', input: { enabled: false } } as never, fakeCtx(storage, ['storage:write'])),
    (e: any) => e.code === 'FORBIDDEN', 'the firewall needs the system scope')
  assert.ok(tools.toolAllowed(tw('preview_storage_change'), user(['system:write'], { isAdmin: true })), 'network changes are offered with the system scope alone')
  assert.ok(!tools.toolAllowed(tw('preview_storage_change'), user(['storage:read'], { isAdmin: true })))
  // Places: created, renamed or removed once approved; a Place never overlaps another.
  const placeList = { place: { list: async () => [{ id: 'p1', name: 'Photos', path: '/srv/data/photos' }] } }
  await tw('request_create_place').run({ name: 'Films', path: '/srv/data/films', createFolder: true } as never, fakeCtx(placeList))
  assert.equal(queued.at(-1)!.procedure, 'place.create')
  assert.deepEqual(queued.at(-1)!.input, { name: 'Films', path: '/srv/data/films', createFolder: true })
  for (const bad of ['/srv/data/photos/2024', '/srv/data', '/srv/data/../etc', '/srv/data/films/', '/']) {
    await assert.rejects(() => tw('request_create_place').run({ name: 'x', path: bad, createFolder: false } as never, fakeCtx(placeList)),
      (e: any) => ['CONFLICT', 'BAD_REQUEST'].includes(e.code), `${bad} is refused`)
  }
  await tw('request_remove_place').run({ placeId: 'p1' } as never, fakeCtx(placeList))
  assert.ok(queued.at(-1)!.destructive && queued.at(-1)!.procedure === 'place.delete' && queued.at(-1)!.title.includes('Photos'))
  await tw('request_rename_place').run({ placeId: 'p1', name: 'Pictures' } as never, fakeCtx(placeList))
  assert.deepEqual(queued.at(-1)!.input, { id: 'p1', name: 'Pictures' })
  await assert.rejects(() => tw('request_rename_place').run({ placeId: 'nope', name: 'x' } as never, fakeCtx(placeList)), (e: any) => e.code === 'NOT_FOUND')
  const placeCalls: string[] = []
  const placeCaller = { place: { mkdir: async () => { placeCalls.push('mkdir') }, create: async () => { placeCalls.push('create'); return { id: 'p2' } } } } as any
  await aa.APPROVAL_PROCEDURES['place.create'](placeCaller, { name: 'Films', path: '/srv/data/films', createFolder: true })
  assert.deepEqual(placeCalls, ['mkdir', 'create'], 'the folder is made before the Place')
  assert.ok(aa.decidable({ status: 'pending', expiresAt: new Date(Date.now() + 1000) }))
  assert.ok(!aa.decidable({ status: 'pending', expiresAt: new Date(Date.now() - 1000) }), 'an expired request cannot be approved')
  assert.ok(!aa.decidable({ status: 'done', expiresAt: new Date(Date.now() + 1000) }), 'nor one decided already')
  assert.deepEqual(aa.outcome({ ok: false, error: 'step 2 failed' }), { ok: false, error: 'step 2 failed' }, 'a plan with a failed step is a failure')
  assert.deepEqual(aa.outcome({ jobId: 'x' }), { ok: true })

  // The protocol itself, with a token whose user and scopes are given.
  const mcp = Fastify()
  await mcp.register(rateLimit, { max: 2000, timeWindow: '1 minute' })
  await mcp.register(mcpRoutes, {
    authenticate: async (h?: string) => h === 'Bearer hsi_pat_test' ? user(['files:read', 'system:read']) : null,
    exclusions: async () => ({ ids: new Set(), paths: [] }),
  })
  const rpc = async (body: object) => {
    const res = await mcp.inject({
      method: 'POST', url: '/mcp', payload: body,
      headers: { authorization: 'Bearer hsi_pat_test', accept: 'application/json, text/event-stream' },
    })
    assert.equal(res.statusCode, 200, res.body)
    return res.json()
  }
  const hello = await rpc(init)
  assert.equal(hello.result.serverInfo.name, 'hsi')
  assert.ok(hello.result.capabilities.tools, 'the server offers tools')
  const listed = (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).result.tools.map((x: { name: string }) => x.name)
  assert.ok(listed.includes('list_files') && listed.includes('system_metrics'), "the token's scopes give their tools")
  assert.ok(!listed.includes('list_apps') && !listed.includes('system_info'), "tools beyond the scopes or the user's rights are not offered")
  const unknown = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_apps', arguments: {} } })
  assert.ok(unknown.error || unknown.result?.isError, 'a tool that is not offered cannot be called')
  await mcp.close()
}
