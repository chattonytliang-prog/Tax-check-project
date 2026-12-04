import { wechatJson, wechatLoginReady } from '../_wechat_login.js'

export async function onRequestGet({ request, env }) {
  return wechatJson({ enabled: await wechatLoginReady(request, env) })
}
