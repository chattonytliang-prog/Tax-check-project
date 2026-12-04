import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSalt, hashPassword, getCurrentUser } from './_auth.js'
import { finishWechatLogin } from './_wechat_login.js'
import { onRequestPost as login } from './login.js'
import { onRequestPost as register } from './register.js'
import { onRequestGet as config } from './wechat/config.js'
import { onRequestPost as start } from './wechat/start.js'

const origin = 'https://tax.example.com'
const appId = 'wx0123456789abcdef'
const appSecret = 'synthetic-test-secret-only-32chars'
const password = 'local-mock-password'
const databases = []
afterEach(() => { databases.splice(0).forEach((database) => database.close()) })

function env({ migrated = true, enabled = true } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  databases.push(sqlite)
  sqlite.exec('PRAGMA foreign_keys=ON')
  for (const file of ['0002_auth.sql', '0004_admin.sql', ...(migrated ? ['0018_wechat_website_login.sql'] : [])]) {
    sqlite.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), 'utf8'))
  }
  const DB = {
    sqlite,
    prepare(sql) {
      let values = []
      const statement = sqlite.prepare(sql)
      return { bind(...args) { values = args; return this }, first() { return Promise.resolve(statement.get(...values) ?? null) },
        run() { return Promise.resolve(statement.run(...values)) } }
    },
    async batch(statements) {
      sqlite.exec('BEGIN')
      try {
        const results = []
        for (const statement of statements) results.push(await statement.run())
        sqlite.exec('COMMIT')
        return results
      } catch (error) { sqlite.exec('ROLLBACK'); throw error }
    },
  }
  return { DB, WECHAT_LOGIN_ENABLED: String(enabled), WECHAT_LOGIN_APP_ID: appId, WECHAT_LOGIN_APP_SECRET: appSecret, WECHAT_LOGIN_ORIGIN: origin }
}

function request(path, options = {}) {
  const { payload, cookie, site = origin, urlOrigin = origin, ip = '192.0.2.10' } = options
  return new Request(`${urlOrigin}${path}`, {
    method: payload ? 'POST' : 'GET',
    headers: {
      ...(payload ? { origin: site, 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      'cf-connecting-ip': ip,
    },
    body: payload ? JSON.stringify(payload) : undefined,
  })
}

const pickCookie = (response, name) => (response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`)) || '').split(';')[0]
const responseLocation = (response) => new URL(response.headers.get('location'))
const status = (response) => responseLocation(response).searchParams.get('wechat')
const session = (response) => pickCookie(response, 'tax_session')
const pilotCookie = (response) => pickCookie(response, '__Host-tax_wx_pilot')

async function launch(environment, options = {}) {
  const response = await start({ env: environment, request: request('/api/auth/wechat/start', { payload: {}, ...options }) })
  expect(response.status).toBe(200)
  const auth = new URL((await response.json()).url)
  return { response, auth, cookie: pickCookie(response, '__Host-tax_wx_state'), state: auth.searchParams.get('state') }
}

const wechat = (openid = 'mock-wechat-identity') => vi.fn(async () => Response.json({ access_token: 'mock-access-token', openid, scope: 'snsapi_login' }))
function callback(environment, qr, provider, { code = 'sample-code', cookie = qr.cookie } = {}) {
  const query = new URLSearchParams({ state: qr.state, code })
  return finishWechatLogin(request(`/api/auth/wechat/callback?${query}`, { cookie }), environment, provider)
}

const linkCookie = (response) => pickCookie(response, '__Host-tax_wx_link')
const authRequest = (verb, username, cookie, extra = {}) => request(`/api/auth/${verb}`, { cookie,
  payload: { username, password, ...(cookie ? { linkWechat: true } : {}), ...extra } })

async function addUser({ DB }, username, role = 'user') {
  const salt = createSalt()
  const id = `id-${username}`
  await DB.prepare('INSERT INTO users (id, username, password_hash, password_salt, role) VALUES (?, ?, ?, ?, ?)')
    .bind(id, username, await hashPassword(password, salt), salt, role).run()
  return id
}

describe('WeChat website login', () => {
  it('stays disabled when only payment settings exist, the migration is absent, or the host is different', async () => {
    const read = (environment, options) => config({ env: environment, request: request('/api/auth/wechat/config', options) }).then((res) => res.json())
    const ready = env()
    expect(await read(ready)).toEqual({ enabled: true })
    expect(await read(env({ migrated: false }))).toEqual({ enabled: false })
    expect(await read({ DB: ready.DB, WECHAT_APP_ID: appId, WECHAT_PAY_ENABLED: 'true' })).toEqual({ enabled: false })
    expect(await read(ready, { urlOrigin: 'https://not-the-tax-site.example' })).toEqual({ enabled: false })
    expect(await (await start({ env: ready, request: request('/api/auth/wechat/start',
      { payload: {}, site: 'https://another.example' }) })).json()).toEqual({ error: 'WECHAT_REQUEST_INVALID' })
  })

  it('binds an existing account after password verification and signs back into the same account', async () => {
    const environment = env()
    const id = await addUser(environment, 'existing')
    environment.DB.sqlite.exec("CREATE TABLE mock_assets (user_id TEXT, points INTEGER); INSERT INTO mock_assets VALUES ('id-existing', 601)")
    const qr = await launch(environment)
    expect(qr.auth.origin).toBe('https://open.weixin.qq.com')
    expect(qr.auth.pathname).toBe('/connect/qrconnect')
    expect(qr.auth.searchParams.get('redirect_uri')).toBe(`${origin}/api/auth/wechat/callback`)
    expect(qr.auth.searchParams.get('scope')).toBe('snsapi_login')
    expect(qr.auth.href).not.toContain(appSecret)
    expect(qr.response.headers.get('cache-control')).toBe('no-store')
    expect(qr.response.headers.getSetCookie()[0]).toContain('Secure; HttpOnly; SameSite=Lax')
    const provider = wechat()
    const first = await callback(environment, qr, provider)
    expect(status(first)).toBe('bind')
    expect(session(first)).toBe('')
    expect(provider).toHaveBeenCalledTimes(1)
    expect(new URL(provider.mock.calls[0][0]).origin).toBe('https://api.weixin.qq.com')
    expect((await login({ env: environment, request: authRequest('login', 'existing', linkCookie(first), { password: 'wrong-password' }) })).status).toBe(401)
    const bound = await login({ env: environment, request: authRequest('login', 'existing', linkCookie(first)) })
    expect(bound.status).toBe(200)
    expect(await bound.json()).toMatchObject({ user: { id } })
    const linked = environment.DB.sqlite.prepare('SELECT * FROM wechat_login_links').get()
    expect(linked).toMatchObject({ user_id: id, app_id: appId, subject_hash: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(JSON.stringify(linked)).not.toContain('mock-wechat-identity')
    expect(JSON.stringify(linked)).not.toContain('mock-access-token')
    const repeat = await callback(environment, await launch(environment), provider)
    expect(responseLocation(repeat).href).toBe(`${origin}/`)
    expect(await getCurrentUser(request('/api/auth/me', { cookie: session(repeat) }), environment.DB)).toMatchObject({ id })
    expect(environment.DB.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get().count).toBe(1)
    expect(environment.DB.sqlite.prepare('SELECT points FROM mock_assets').get().points).toBe(601)
  })

  it('allows explicit registration after scanning and rejects a second account for the same binding', async () => {
    const environment = env(), provider = wechat()
    const first = await callback(environment, await launch(environment), provider)
    const parallel = await callback(environment, await launch(environment), provider)
    const signUp = await register({ env: environment, request: authRequest('register', 'new-user', linkCookie(first)) })
    expect(signUp.status).toBe(201)
    const signUpUser = (await signUp.json()).user
    const duplicate = await register({ env: environment, request: authRequest('register', 'second-user', linkCookie(parallel)) })
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toEqual({ error: 'WECHAT_LINK_CONFLICT' })
    expect(environment.DB.sqlite.prepare('SELECT username FROM users').all()).toEqual([{ username: 'new-user' }])
    const next = await callback(environment, await launch(environment), provider)
    expect(await getCurrentUser(request('/api/auth/me', { cookie: session(next) }), environment.DB)).toMatchObject({ id: signUpUser.id })
  })

  it('expires a scan, checks the browser, and cleans up repeat requests without minting a session', async () => {
    const environment = env(), provider = wechat()
    const qr = await launch(environment)
    const unrelated = await launch(environment)
    const wrongBrowser = await callback(environment, qr, provider, { cookie: unrelated.cookie })
    expect(status(wrongBrowser)).toBe('expired')
    const cancelled = await callback(environment, qr, provider, { code: 'authdeny' })
    expect(status(cancelled)).toBe('cancelled')
    expect(status(await callback(environment, qr, provider))).toBe('expired')
    environment.DB.sqlite.exec('UPDATE wechat_login_requests SET expires_at = 0')
    expect(status(await callback(environment, unrelated, provider))).toBe('expired')
    expect(provider).not.toHaveBeenCalled()
    expect(environment.DB.sqlite.prepare('SELECT COUNT(*) AS count FROM sessions').get().count).toBe(0)
  })

  it('keeps normal passwords usable when disabled, blocks admin bindings, and honors account suspension', async () => {
    const noWechat = env({ migrated: false, enabled: false })
    const adminId = await addUser(noWechat, 'admin', 'admin')
    const plain = await login({ env: noWechat, request: authRequest('login', 'admin') })
    expect(plain.status).toBe(200)
    expect((await plain.json()).user.id).toBe(adminId)
    const environment = env(), provider = wechat()
    const userId = await addUser(environment, 'ordinary')
    await addUser(environment, 'manager', 'admin')
    const pending = await callback(environment, await launch(environment), provider)
    expect((await login({ env: environment, request: authRequest('login', 'manager', linkCookie(pending)) })).status).toBe(403)
    expect((await login({ env: environment, request: authRequest('login', 'ordinary', linkCookie(pending)) })).status).toBe(200)
    environment.DB.sqlite.prepare('UPDATE users SET disabled_at = CURRENT_TIMESTAMP WHERE id = ?').run(userId)
    const rejected = await callback(environment, await launch(environment), provider)
    expect(status(rejected)).toBe('restricted')
    expect(session(rejected)).toBe('')
  })

  it('treats a provider error as a safe retry without exposing the response or credentials', async () => {
    const environment = env()
    const provider = vi.fn(async () => { throw new Error('mock secret access-token error') })
    const failed = await callback(environment, await launch(environment), provider)
    expect(status(failed)).toBe('error')
    expect(failed.headers.get('location')).not.toContain('secret')
    expect(await failed.text()).toBe('')
  })

  it('limits bursts of QR starts from one address', async () => {
    const environment = env()
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    try {
      for (let count = 0; count < 12; count += 1) await launch(environment)
      const response = await start({ env: environment, request: request('/api/auth/wechat/start', { payload: {} }) })
      expect(response.status).toBe(429)
    } finally { vi.restoreAllMocks() }
  })

  it('admits only a browser that verified the configured pilot account password and expires its access', async () => {
    const environment = env()
    await addUser(environment, 'test2')
    await addUser(environment, 'other')
    environment.WECHAT_LOGIN_ENABLED = 'pilot'
    const read = (cookie) => config({ env: environment, request: request('/api/auth/wechat/config', { cookie }) }).then((res) => res.json())
    const passwordLogin = (username, extra) => login({ env: environment, request: authRequest('login', username, undefined, extra) })
    expect(await read()).toEqual({ enabled: false })
    expect(pilotCookie(await passwordLogin('test2'))).toBe('')
    environment.WECHAT_LOGIN_PILOT_USER_ID = 'id-test2'
    expect(pilotCookie(await passwordLogin('test2', { password: 'not-the-password' }))).toBe('')
    expect(pilotCookie(await passwordLogin('other'))).toBe('')
    const direct = await passwordLogin('test2')
    const pass = pilotCookie(direct)
    expect(pass).toMatch(/^__Host-tax_wx_pilot=\d+\.[a-f0-9]{64}\.[a-f0-9]{64}$/)
    expect(direct.headers.getSetCookie().some((entry) => entry.includes('Max-Age=1800') && entry.includes('Secure; HttpOnly; SameSite=Lax'))).toBe(true)
    expect(await read(pass)).toEqual({ enabled: true })
    const tampered = pass.slice(0, -1) + (pass.endsWith('a') ? 'b' : 'a')
    expect(await read(tampered)).toEqual({ enabled: false })
    expect((await start({ env: environment, request: request('/api/auth/wechat/start', { payload: {} }) })).status).toBe(503)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000)
    try { expect(await read(pass)).toEqual({ enabled: false }) } finally { vi.restoreAllMocks() }
  })

  it('binds and reauthenticates only the pilot account and leaves ordinary password access intact', async () => {
    const environment = env(), provider = wechat()
    const pilotId = await addUser(environment, 'test2')
    await addUser(environment, 'other')
    Object.assign(environment, { WECHAT_LOGIN_ENABLED: 'pilot', WECHAT_LOGIN_PILOT_USER_ID: pilotId })
    const direct = await login({ env: environment, request: authRequest('login', 'test2') })
    const pass = pilotCookie(direct)
    const qr = await launch(environment, { cookie: pass })
    expect(status(await callback(environment, qr, provider))).toBe('restricted')
    expect(provider).not.toHaveBeenCalled()
    const first = await callback(environment, qr, provider, { cookie: `${qr.cookie}; ${pass}` })
    const pending = `${linkCookie(first)}; ${pass}`
    expect(status(first)).toBe('bind')
    expect((await login({ env: environment, request: authRequest('login', 'other', pending) })).status).toBe(409)
    expect((await register({ env: environment, request: authRequest('register', 'another', pending) })).status).toBe(409)
    expect((await login({ env: environment, request: authRequest('login', 'other') })).status).toBe(200)
    expect((await login({ env: environment, request: authRequest('login', 'test2', pending) })).status).toBe(200)
    const next = await launch(environment, { cookie: pass })
    const signedIn = await callback(environment, next, provider, { cookie: `${next.cookie}; ${pass}` })
    expect(await getCurrentUser(request('/api/auth/me', { cookie: session(signedIn) }), environment.DB)).toMatchObject({ id: pilotId })
    expect(environment.DB.sqlite.prepare('SELECT user_id FROM wechat_login_links').all()).toEqual([{ user_id: pilotId }])
    expect(environment.DB.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get().count).toBe(2)
    environment.DB.sqlite.prepare('UPDATE wechat_login_links SET user_id = ?').run('id-other')
    const wrongUser = await launch(environment, { cookie: pass })
    const restricted = await callback(environment, wrongUser, provider, { cookie: `${wrongUser.cookie}; ${pass}` })
    expect(status(restricted)).toBe('restricted')
    expect(session(restricted)).toBe('')
  })
})
