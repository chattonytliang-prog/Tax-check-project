import { useEffect, useRef, useState } from 'react'
import { apiGet, apiSend } from './apiClient'

const returnMessage: Record<string, string> = {
  expired: '微信扫码已过期，请重新扫码。',
  cancelled: '已取消微信授权，仍可用账号密码登录。',
  restricted: '该账号不能使用微信登录，请用账号密码登录。',
  error: '微信暂时无法完成登录，请重试或使用账号密码。',
}

export const wechatLinkMessages: Record<string, string> = {
  WECHAT_UNAVAILABLE: '暂时无法完成微信绑定。请重新扫码，或使用账号密码。',
  WECHAT_LINK_EXPIRED: '微信授权已过期。请重新扫码，或仅用账号密码登录。',
  WECHAT_LINK_CONFLICT: '微信或账号已绑定，未更改原账号。请重新扫码或使用账号密码。',
  WECHAT_ACCOUNT_RESTRICTED: '管理员账号须使用密码登录，不能绑定微信。',
}

export function useWechatWebsiteLogin(loggedIn: boolean) {
  const [supported, setSupported] = useState(false)
  const [returnStatus, setReturnStatus] = useState(() => new URL(window.location.href).searchParams.get('wechat') || '')
  const [error, setError] = useState(() => Object.hasOwn(returnMessage, returnStatus) ? returnMessage[returnStatus] : '')
  const [starting, setStarting] = useState(false)
  const flight = useRef(false)

  useEffect(() => {
    const url = new URL(window.location.href)
    if (url.searchParams.has('wechat')) {
      url.searchParams.delete('wechat')
      window.history.replaceState(window.history.state, '', url)
    }
  }, [])

  useEffect(() => {
    if (loggedIn) return
    let active = true
    void apiGet<{ enabled: boolean }>('/api/auth/wechat/config').then(({ enabled }) => {
      if (active) setSupported(enabled === true)
    }).catch(() => { if (active) setSupported(false) })
    return () => { active = false }
  }, [loggedIn])

  async function start() {
    if (!supported || flight.current) return
    flight.current = true
    setStarting(true)
    setError('')
    try {
      const result = await apiSend<{ url: string }>('/api/auth/wechat/start', 'POST', {})
      const url = new URL(result.url)
      if (url.origin !== 'https://open.weixin.qq.com' || url.pathname !== '/connect/qrconnect' || url.username || url.password) {
        throw new Error('unexpected authorization destination')
      }
      window.location.assign(url.href)
    } catch (problem) {
      setError(problem instanceof Error && problem.message === 'WECHAT_TRY_LATER'
        ? '扫码请求过多，请等一分钟再试。' : '暂时打不开微信扫码页，请重试或使用账号密码。')
    } finally {
      setStarting(false)
      flight.current = false
    }
  }

  return {
    supported, starting, error, start,
    linking: supported && returnStatus === 'bind',
    cancel() { setReturnStatus(''); setError('') },
  }
}
