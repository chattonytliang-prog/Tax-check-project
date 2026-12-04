import { json } from '../_utils.js'
import { createSession, getCurrentUser } from './_auth.js'

const STATE_COOKIE = '__Host-tax_wx_state'
const LINK_COOKIE = '__Host-tax_wx_link'
const PILOT_COOKIE = '__Host-tax_wx_pilot'
const STATE_SECONDS = 300
const LINK_SECONDS = 600
const PILOT_SECONDS = 1800
const TOKEN_SHAPE = /^[a-f0-9]{64}$/
const NO_CACHE = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }
const encoder = new TextEncoder()
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
const nonce = () => hex(crypto.getRandomValues(new Uint8Array(32)))
const digest = async (text) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))))
const cookie = (key, value, ttl) => `${key}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${ttl}`

function cookieValue(request, name) {
  const entries = (request.headers.get('cookie') || '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`))
  return entries.length === 1 ? entries[0].slice(name.length + 1) : ''
}

function cookieToken(request, name) {
  const token = cookieValue(request, name)
  return TOKEN_SHAPE.test(token) ? token : ''
}

export function wechatLoginConfig(request, env) {
  const mode = env.WECHAT_LOGIN_ENABLED
  if (!['true', 'pilot'].includes(mode) || !env.DB) return null
  const pilotUserId = mode === 'pilot' ? String(env.WECHAT_LOGIN_PILOT_USER_ID || '').trim() : ''
  if (mode === 'pilot' && !/^[A-Za-z0-9_-]{1,128}$/.test(pilotUserId)) return null
  const appId = String(env.WECHAT_LOGIN_APP_ID || '').trim()
  const appSecret = String(env.WECHAT_LOGIN_APP_SECRET || '').trim()
  const origin = String(env.WECHAT_LOGIN_ORIGIN || '').trim()
  if (!/^wx[a-f0-9]{16}$/i.test(appId) || !/^[a-z0-9_-]{24,128}$/i.test(appSecret)) return null
  try {
    const parsed = new URL(origin)
    if (parsed.origin !== origin || parsed.protocol !== 'https:' || new URL(request.url).origin !== origin) return null
    return { appId, appSecret, origin, pilotUserId }
  } catch {
    return null
  }
}

const pilotKey = (config) => crypto.subtle.importKey(
  'raw', encoder.encode(config.appSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
)
const pilotPayload = (config, expires, random) => encoder.encode(
  ['wechat-website-login-pilot-v1', config.origin, config.appId, config.pilotUserId, expires, random].join('\0'),
)

async function hasPilotAccess(request, config) {
  if (!config.pilotUserId) return true
  const match = /^(\d{10})\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(cookieValue(request, PILOT_COOKIE))
  if (!match) return false
  const [, expires, random, signature] = match
  const now = Math.floor(Date.now() / 1000)
  if (Number(expires) <= now || Number(expires) > now + PILOT_SECONDS) return false
  const bytes = Uint8Array.from(signature.match(/../g), (byte) => Number.parseInt(byte, 16))
  return crypto.subtle.verify('HMAC', await pilotKey(config), bytes, pilotPayload(config, expires, random))
}

// Only called by the password login handler after verifying the account password.
export async function addWechatPilotCookie(response, request, env, user) {
  const config = wechatLoginConfig(request, env)
  if (!config?.pilotUserId || !allowsPost(request, config) || user.id !== config.pilotUserId
    || user.role !== 'user' || user.username?.toLowerCase() !== 'test2') return response
  try {
    const expires = String(Math.floor(Date.now() / 1000) + PILOT_SECONDS)
    const random = nonce()
    const signature = hex(new Uint8Array(await crypto.subtle.sign('HMAC', await pilotKey(config), pilotPayload(config, expires, random))))
    return withCookies(response, cookie(PILOT_COOKIE, `${expires}.${random}.${signature}`, PILOT_SECONDS))
  } catch {
    // Pilot setup must never interrupt password login.
    return response
  }
}

export function wechatJson(data, status = 200) {
  return json(data, { status, headers: NO_CACHE })
}

function withCookies(response, ...values) {
  for (const value of values) response.headers.append('set-cookie', value)
  return response
}

function redirect(config, result, ...cookies) {
  const target = new URL('/', config.origin)
  if (result) target.searchParams.set('wechat', result)
  return withCookies(new Response(null, { status: 303, headers: { ...NO_CACHE, location: target.href } }), ...cookies)
}

function allowsPost(request, config) {
  return request.headers.get('origin') === config.origin
    && (request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')
}

export async function startWechatLogin(request, env) {
  const config = wechatLoginConfig(request, env)
  if (!config) return wechatJson({ error: 'WECHAT_UNAVAILABLE' }, 503)
  if (!allowsPost(request, config)) return wechatJson({ error: 'WECHAT_REQUEST_INVALID' }, 403)
  if (!await hasPilotAccess(request, config)) return wechatJson({ error: 'WECHAT_UNAVAILABLE' }, 503)
  const db = env.DB
  if (await getCurrentUser(request, db)) return wechatJson({ error: 'WECHAT_ALREADY_SIGNED_IN' }, 409)
  const now = Date.now()
  // Cloudflare supplies this header. Store only a short-lived, time-scoped digest.
  const windowEnd = (Math.floor(now / 60_000) + 1) * 60_000
  const bucket = await digest(`${config.appId}:${windowEnd}:${request.headers.get('cf-connecting-ip') || 'unknown'}`)
  const rate = await db.prepare(`INSERT INTO wechat_login_rate_windows (bucket_hash, hits, expires_at) VALUES (?, 1, ?)
    ON CONFLICT(bucket_hash) DO UPDATE SET hits = hits + 1 WHERE hits < 12 RETURNING hits`).bind(bucket, windowEnd).first()
  if (!rate) return wechatJson({ error: 'WECHAT_TRY_LATER' }, 429)
  const state = nonce(), browser = nonce()
  const hashes = await Promise.all([digest(state), digest(browser)])
  await db.batch([
    db.prepare('DELETE FROM wechat_login_rate_windows WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM wechat_login_requests WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM wechat_login_pending WHERE expires_at <= ?').bind(now),
    db.prepare('INSERT INTO wechat_login_requests (state_hash, browser_hash, app_id, expires_at) VALUES (?, ?, ?, ?)').bind(...hashes, config.appId, now + STATE_SECONDS * 1000),
  ])
  const url = new URL('https://open.weixin.qq.com/connect/qrconnect')
  url.search = new URLSearchParams({
    appid: config.appId, redirect_uri: `${config.origin}/api/auth/wechat/callback`,
    response_type: 'code', scope: 'snsapi_login', state,
  }).toString()
  url.hash = 'wechat_redirect'
  return withCookies(wechatJson({ url: url.href }), cookie(STATE_COOKIE, browser, STATE_SECONDS), cookie(LINK_COOKIE, '', 0))
}

async function exchangeCode(config, code, requestWechat) {
  const url = new URL('https://api.weixin.qq.com/sns/oauth2/access_token')
  url.search = new URLSearchParams({ appid: config.appId, secret: config.appSecret, code, grant_type: 'authorization_code' }).toString()
  const response = await requestWechat(url.href, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000) })
  if (!response.ok) return null
  const reply = await response.json()
  if ((reply.errcode && reply.errcode !== 0) || typeof reply.openid !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(reply.openid)
    || typeof reply.access_token !== 'string' || !reply.access_token || !String(reply.scope || '').split(/[,\s]+/).includes('snsapi_login')) return null
  return digest(`${config.appId}\0${reply.openid}`)
}

export async function finishWechatLogin(request, env, requestWechat = fetch) {
  const config = wechatLoginConfig(request, env)
  if (!config) return wechatJson({ error: 'WECHAT_UNAVAILABLE' }, 503)
  const db = env.DB, url = new URL(request.url)
  const state = url.searchParams.get('state') || '', browser = cookieToken(request, STATE_COOKIE)
  const clearState = cookie(STATE_COOKIE, '', 0)
  if (!TOKEN_SHAPE.test(state) || !browser) return redirect(config, 'expired')
  try {
    if (!await hasPilotAccess(request, config)) return redirect(config, 'restricted', clearState)
    const hashes = await Promise.all([digest(state), digest(browser)])
    const challenge = await db.prepare(`DELETE FROM wechat_login_requests
      WHERE state_hash = ? AND browser_hash = ? AND app_id = ? AND expires_at > ? RETURNING app_id`)
      .bind(...hashes, config.appId, Date.now()).first()
    if (!challenge) return redirect(config, 'expired')
    if (await getCurrentUser(request, db)) return redirect(config, '', clearState)
    const code = url.searchParams.get('code') || ''
    if (!code || code === 'authdeny') return redirect(config, 'cancelled', clearState)
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(code)) return redirect(config, 'error', clearState)

    const subject = await exchangeCode(config, code, requestWechat)
    if (!subject) return redirect(config, 'error', clearState)
    const linked = await db.prepare(`SELECT users.id, users.role, users.disabled_at FROM wechat_login_links links
      JOIN users ON users.id = links.user_id WHERE links.app_id = ? AND links.subject_hash = ?`).bind(config.appId, subject).first()
    if (linked) {
      if (linked.disabled_at || linked.role !== 'user' || (config.pilotUserId && linked.id !== config.pilotUserId)) {
        return redirect(config, 'restricted', clearState, cookie(LINK_COOKIE, '', 0))
      }
      const session = await createSession(db, linked.id)
      return redirect(config, '', clearState, cookie(LINK_COOKIE, '', 0), session.cookie)
    }
    const pending = nonce()
    await db.prepare('INSERT INTO wechat_login_pending (token_hash, app_id, subject_hash, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await digest(pending), config.appId, subject, Date.now() + LINK_SECONDS * 1000).run()
    return redirect(config, 'bind', clearState, cookie(LINK_COOKIE, pending, LINK_SECONDS))
  } catch {
    // Upstream URLs contain credentials; never use the generic error body here.
    return redirect(config, 'error', clearState)
  }
}

export async function consumeWechatLink(request, env, userId, { registering = false } = {}) {
  const config = wechatLoginConfig(request, env), token = cookieToken(request, LINK_COOKIE)
  if (!config || !allowsPost(request, config) || !token || await getCurrentUser(request, env.DB)) return null
  if (config.pilotUserId && (registering || userId !== config.pilotUserId || !await hasPilotAccess(request, config))) return null
  return env.DB.prepare(`DELETE FROM wechat_login_pending WHERE token_hash = ? AND app_id = ? AND expires_at > ?
    RETURNING app_id, subject_hash`).bind(await digest(token), config.appId, Date.now()).first()
}

export function insertWechatLink(db, pending, userId, { tolerateConflict = false } = {}) {
  return db.prepare(`INSERT INTO wechat_login_links (app_id, subject_hash, user_id) VALUES (?, ?, ?)
    ${tolerateConflict ? 'ON CONFLICT DO NOTHING RETURNING user_id' : ''}`).bind(pending.app_id, pending.subject_hash, userId)
}

export function clearWechatLinkCookie(response) {
  return withCookies(response, cookie(LINK_COOKIE, '', 0))
}

export async function wechatLoginReady(request, env) {
  const config = wechatLoginConfig(request, env)
  if (!config) return false
  try {
    if (!await hasPilotAccess(request, config)) return false
    const { count } = await env.DB.prepare(`SELECT count(*) AS count FROM sqlite_master
      WHERE type = 'table' AND name IN ('wechat_login_links', 'wechat_login_requests', 'wechat_login_pending', 'wechat_login_rate_windows')`).first()
    return count === 4
  } catch {
    return false
  }
}
