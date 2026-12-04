import { startWechatLogin, wechatJson } from '../_wechat_login.js'

export async function onRequestPost({ request, env }) {
  try {
    return await startWechatLogin(request, env)
  } catch {
    return wechatJson({ error: 'WECHAT_UNAVAILABLE' }, 503)
  }
}
