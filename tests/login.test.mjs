import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const load = async entry => import('data:text/javascript;base64,' + Buffer.from((await build({
  entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', write: false })).outputFiles[0].contents).toString('base64'))
const { default: worker } = await load('worker/src/index.ts')
const { totp, clientAddress, SESSION_MS } = await load('worker/src/login.ts')
const api = await load('src/api.ts')

const PASSWORD = 'dashboard-pass'
const start = Date.parse('2026-12-30T01:00:00Z')
function setup(ctx) {
  ctx.mock.timers.enable({ apis: ['Date'], now: start })
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync('worker/schema-paper.sql', 'utf8'))
  const bound = (query, args = []) => ({
    first: async () => sql.prepare(query).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(query).all(...args) }),
    run: async () => ({ meta: sql.prepare(query).run(...args) }),
  })
  const env = { DASHBOARD_API_KEY: PASSWORD, KB_APP_KEY: 'key', KB_APP_SECRET: 'app-secret', DEPLOY_PROBE_TOKEN: 'probe',
    PAPER_DB: { prepare: query => ({ ...bound(query), bind: (...args) => bound(query, args) }) } }
  const call = async (path, { body = {}, token, ip = '203.0.113.1', method = 'POST' } = {}) => {
    const response = await worker.fetch(new Request('https://localhost' + path, { method,
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) }), env)
    return { ...await response.json(), status: response.status }
  }
  const login = (extra = {}, ip) => call('/api/auth/login', { body: { password: PASSWORD, ...extra }, ip })
  const codeNow = (secret, shift = 0) => totp(secret, Math.floor(Date.now() / 30_000) + shift)
  const enroll = async () => {
    const { secret } = await login()
    const done = await login({ code: await codeNow(secret) })
    ctx.mock.timers.tick(30_000)
    return { secret, ...done }
  }
  // An address the live route answers without KB: it reads the session first.
  const allowed = async token => (await call('/api/notifications', { body: { action: 'list' }, token })).status !== 401
  return { sql, env, call, login, codeNow, enroll, allowed, tick: ms => ctx.mock.timers.tick(ms) }
}
const wrong = code => String((Number(code) + 1) % 1_000_000).padStart(6, '0')

test('codes match the RFC 6238 reference values', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']])
    assert.equal(await totp(secret, Math.floor(seconds / 30)), code)
})

test('the password alone opens nothing: not as a token, not as a sign-in', async ctx => {
  const { call, login, enroll, allowed } = setup(ctx)
  assert.equal(await allowed(PASSWORD), false)
  const first = await login()
  assert.equal(first.step, 'enroll')
  assert.equal(first.token, undefined)
  const { token } = await enroll()
  assert.equal(await allowed(token), true)
  const again = await login()
  assert.deepEqual([again.status, again.step, again.token, again.secret], [200, 'code', undefined, undefined])
  assert.equal((await call('/api/auth/login', { body: { password: 'nope' } })).status, 401)
})

test('every route needs a session except health, sign-in and the deploy check', async ctx => {
  const { call } = setup(ctx)
  const paths = new Set([...readFileSync('worker/src/index.ts', 'utf8').matchAll(/url\.pathname === "(\/api\/[^"]+)"/g)].map(match => match[1]))
  assert.ok(paths.has('/api/live/trial') && paths.size > 10)
  for (const path of [...paths, '/api/unknown']) {
    if (path === '/api/health' || path === '/api/deploy/verify') continue
    for (const token of [undefined, PASSWORD, 'a'.repeat(64)])
      assert.equal((await call(path, { token })).status, 401, path)
  }
  assert.equal((await call('/api/health', { method: 'GET' })).status, 200)
  assert.equal((await call('/api/deploy/verify')).status, 404)
  assert.equal((await call('/api/auth/login', { body: '{bad' })).status, 400)
})

test('a session ends after 12 hours, at logout, and when the password changes', async ctx => {
  const { env, call, login, enroll, codeNow, allowed, tick } = setup(ctx)
  const { token, secret } = await enroll()
  tick(SESSION_MS - 31_000)
  assert.equal(await allowed(token), true)
  tick(1_000)
  assert.equal(await allowed(token), false)
  const second = (await login({ code: await codeNow(secret) })).token
  tick(30_000)
  const third = (await login({ code: await codeNow(secret) })).token
  await call('/api/auth/logout', { token: second })
  assert.deepEqual([await allowed(second), await allowed(third)], [false, true])
  env.DASHBOARD_API_KEY = 'changed'
  assert.equal(await allowed(third), false)
})

test('a code works once, within one step of clock difference', async ctx => {
  const { login, enroll, codeNow } = setup(ctx)
  const { secret } = await enroll()
  assert.equal((await login({ code: await codeNow(secret, -3) })).status, 401)
  assert.equal((await login({ code: await codeNow(secret, 3) })).status, 401)
  const code = await codeNow(secret)
  const both = await Promise.all([login({ code }), login({ code })])
  assert.deepEqual(both.map(reply => reply.status).sort(), [200, 401])
  assert.equal((await login({ code: await codeNow(secret, -1) })).status, 401)
  assert.equal((await login({ code: await codeNow(secret, 1) })).status, 200)
})

test('parallel wrong passwords stop at five per address, and the owner elsewhere still gets in', async ctx => {
  const { call, login, tick } = setup(ctx)
  const replies = await Promise.all(Array.from({ length: 20 }, () => call('/api/auth/login', { body: { password: 'guess' } })))
  assert.equal(replies.filter(reply => reply.status === 401).length, 5)
  assert.equal(replies.filter(reply => reply.status === 429).length, 15)
  assert.equal((await login()).status, 429)
  assert.equal((await login({}, '198.51.100.7')).status, 200)
  tick(15 * 60_000)
  assert.equal((await login()).status, 200)
})

test('wrong codes stop at five per address and ten in total, even with the right password', async ctx => {
  const { login, enroll, codeNow } = setup(ctx)
  const { secret } = await enroll()
  const bad = wrong(await codeNow(secret, 50))
  const guess = async ip => (await login({ code: bad }, ip)).status
  const from = async (ip, count) => { const seen = []; for (let i = 0; i < count; i++) seen.push(await guess(ip)); return seen }
  assert.deepEqual(await from('203.0.113.9', 6), [401, 401, 401, 401, 401, 429])
  assert.deepEqual(await from('203.0.113.10', 5), [401, 401, 401, 401, 401])
  assert.deepEqual(await from('203.0.113.11', 1), [429])
})

test('correct sign-ins do not use up tries', async ctx => {
  const { login, enroll, codeNow, tick } = setup(ctx)
  const { secret } = await enroll()
  for (let i = 0; i < 12; i++) {
    assert.equal((await login()).step, 'code')
    assert.ok((await login({ code: await codeNow(secret) })).token)
    tick(30_000)
  }
})

test('the recovery code enrolls a new app, and the old app works until that is confirmed', async ctx => {
  const { login, enroll, codeNow, allowed, tick } = setup(ctx)
  const old = await enroll()
  assert.match(old.recovery_code, /^([A-Z2-7]{5}-){3}[A-Z2-7]{5}$/)
  assert.equal((await login({ recovery: 'AAAAA-AAAAA-AAAAA-AAAAA' })).status, 401)
  const next = await login({ recovery: ' ' + old.recovery_code.toLowerCase() })
  assert.equal(next.step, 'enroll')
  assert.equal(next.token, undefined)
  const stillOld = await login({ code: await codeNow(old.secret) })
  assert.ok(stillOld.token)
  tick(30_000)
  const done = await login({ code: await codeNow(next.secret) })
  assert.ok(done.token && done.recovery_code !== old.recovery_code)
  tick(30_000)
  assert.deepEqual([await allowed(old.token), await allowed(stillOld.token), await allowed(done.token)], [false, false, true])
  assert.equal((await login({ code: await codeNow(old.secret) })).status, 401)
  assert.equal((await login({ recovery: old.recovery_code })).status, 401)
})

test('an unfinished enrollment lapses after 15 minutes', async ctx => {
  const { login, codeNow, tick } = setup(ctx)
  const { secret } = await login()
  tick(15 * 60_000)
  assert.equal((await login({ code: await codeNow(secret) })).status, 401)
})

test('the database never holds the secret, recovery code or session in readable form', async ctx => {
  const { sql, enroll, login } = setup(ctx)
  const { secret, token, recovery_code } = await enroll()
  const pending = (await login({ recovery: recovery_code })).secret
  const stored = JSON.stringify(['login_mfa', 'login_sessions', 'login_attempts'].map(table => sql.prepare('SELECT * FROM ' + table).all()))
  for (const value of [secret, pending, token, recovery_code, recovery_code.replaceAll('-', ''), PASSWORD]) assert.ok(!stored.includes(value))
})

test('a database failure refuses entry without signing the owner out', async ctx => {
  const { env, enroll, call, login } = setup(ctx)
  const { token } = await enroll()
  env.PAPER_DB = { prepare() { throw Error('D1 down') } }
  assert.equal((await call('/api/live/trial', { token })).status, 503)
  assert.equal((await login()).status, 503)
})

test('one IPv6 network counts as one address', () => {
  assert.equal(clientAddress('2001:db8:0:1::5'), clientAddress('2001:0db8:0:1:ffff:1:2:3'))
  assert.notEqual(clientAddress('2001:db8:0:1::5'), clientAddress('2001:db8:0:2::5'))
  assert.equal(clientAddress('::1'), '0:0:0:0::/64')
  assert.equal(clientAddress('203.0.113.1'), '203.0.113.1')
})

test('the deploy script creates the same sign-in tables as the schema', () => {
  const deploy = readFileSync('scripts/deploy-verified-production.mjs', 'utf8')
  const tables = readFileSync('worker/schema-paper.sql', 'utf8').match(/CREATE TABLE IF NOT EXISTS login_.*(?=;)/g)
  assert.equal(tables.length, 3)
  for (const table of tables) assert.ok(deploy.includes(table), table)
})

test('screens reach the server only through the shared helper', () => {
  for (const file of readdirSync('src').filter(name => /\.tsx?$/.test(name) && name !== 'api.ts'))
    assert.doesNotMatch(readFileSync('src/' + file, 'utf8'), /\bfetch\(|'Bearer '/, file)
})

test('the shared helper reports an expired session once with its own token, and never for a sign-in', async ctx => {
  const seen = []
  const stop = api.onSessionExpired(token => seen.push(token))
  ctx.mock.method(globalThis, 'fetch', async () => Response.json({ success: false, message: '만료' }, { status: 401 }))
  await assert.rejects(api.postOrThrow('old', '/api/live/trial', { action: 'status' }, '조회 실패'), /만료/)
  assert.equal((await api.postApi('', '/api/auth/login', {})).ok, false)
  stop()
  assert.deepEqual(seen, ['old'])
  ctx.mock.method(globalThis, 'fetch', async () => new Response('<html>', { status: 502 }))
  await assert.rejects(api.postApi('t', '/api/live/trial'), /HTTP 502/)
  ctx.mock.method(globalThis, 'fetch', async () => Response.json({ success: true }, { status: 500 }))
  assert.equal((await api.postApi('t', '/api/live/trial')).ok, false)
})
