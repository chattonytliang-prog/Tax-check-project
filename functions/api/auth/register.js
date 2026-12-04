import { badRequest, json, readJson, requireDb, serverError } from '../_utils.js'
import { createSalt, createSession, hashPassword, normalizeUsername, validateCredentials } from './_auth.js'
import { clearWechatLinkCookie, consumeWechatLink, insertWechatLink, wechatJson } from './_wechat_login.js'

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

    const existing = await db.prepare('SELECT id FROM users WHERE username = ?').bind(username).first()
    if (existing) {
      return json({ error: 'Username already exists' }, { status: 409 })
    }

    const id = crypto.randomUUID()
    const salt = createSalt()
    const passwordHash = await hashPassword(password, salt)

    const createUser = db.prepare(
        `INSERT INTO users (id, username, password_hash, password_salt, created_at, updated_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      )
      .bind(id, username, passwordHash, salt)
    if (linking) {
      const pending = await consumeWechatLink(request, env, id, { registering: true })
      if (!pending) return clearWechatLinkCookie(wechatJson({ error: 'WECHAT_LINK_EXPIRED' }, 409))
      try {
        await db.batch([createUser, insertWechatLink(db, pending, id)])
      } catch (error) {
        if (/unique constraint failed/i.test(String(error))) {
          return clearWechatLinkCookie(wechatJson({ error: 'WECHAT_LINK_CONFLICT' }, 409))
        }
        throw error
      }
    } else {
      await createUser.run()
    }

    const session = await createSession(db, id)
    const response = json(
      { user: { id, username, role: 'user', actor: null } },
      {
        status: 201,
        headers: { 'set-cookie': session.cookie },
      },
    )
    return linking ? clearWechatLinkCookie(response) : response
  } catch (error) {
    if (linking) return wechatJson({ error: 'WECHAT_UNAVAILABLE' }, 503)
    return serverError(error)
  }
}
