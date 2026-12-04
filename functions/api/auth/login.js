import { badRequest, json, readJson, requireDb, serverError } from '../_utils.js'
import { createSession, hashPassword, normalizeUsername, validateCredentials } from './_auth.js'
import { addWechatPilotCookie, clearWechatLinkCookie, consumeWechatLink, insertWechatLink, wechatJson } from './_wechat_login.js'

export async function onRequestPost({ request, env }) {
  let linking = false
  try {
    const db = requireDb(env)
    const body = await readJson(request)
    linking = body.linkWechat === true
    const username = normalizeUsername(body.username)
    const password = String(body.password || '')
    const validationError = validateCredentials(username, password)

    if (validationError) {
      return badRequest(validationError)
    }

    const user = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first()
    if (!user) {
      return json({ error: 'Invalid username or password' }, { status: 401 })
    }
    if (user.disabled_at) {
      return json({ error: 'Account disabled' }, { status: 403 })
    }

    const passwordHash = await hashPassword(password, user.password_salt)
    if (passwordHash !== user.password_hash) {
      return json({ error: 'Invalid username or password' }, { status: 401 })
    }

    if (linking) {
      if (user.role !== 'user') return wechatJson({ error: 'WECHAT_ACCOUNT_RESTRICTED' }, 403)
      const pending = await consumeWechatLink(request, env, user.id)
      if (!pending) return clearWechatLinkCookie(wechatJson({ error: 'WECHAT_LINK_EXPIRED' }, 409))
      const linked = await insertWechatLink(db, pending, user.id, { tolerateConflict: true }).first()
      if (!linked) return clearWechatLinkCookie(wechatJson({ error: 'WECHAT_LINK_CONFLICT' }, 409))
    }

    const session = await createSession(db, user.id)
    const response = json(
      { user: { id: user.id, username: user.username, role: user.role || 'user', actor: null } },
      {
        headers: { 'set-cookie': session.cookie },
      },
    )
    const withPilot = await addWechatPilotCookie(response, request, env, user)
    return linking ? clearWechatLinkCookie(withPilot) : withPilot
  } catch (error) {
    if (linking) return wechatJson({ error: 'WECHAT_UNAVAILABLE' }, 503)
    return serverError(error)
  }
}
