import { finishWechatLogin } from '../_wechat_login.js'

export function onRequestGet({ request, env }) {
  return finishWechatLogin(request, env)
}
