import {
  FIVE_STAR_ENDPOINT,
  GACHA_LOGIN_ENDPOINT,
  USER_AGENT,
  getStarRailRegion
} from './constants.js'

export class MysApiError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'MysApiError'
    this.code = details.code || 'MYS_API_ERROR'
    this.retcode = details.retcode ?? null
    this.httpStatus = details.httpStatus ?? null
    this.apiMessage = details.apiMessage || ''
    this.retryable = Boolean(details.retryable)
  }
}

function extractEhrpgToken(headers) {
  let setCookies = []
  try {
    if (typeof headers.getSetCookie === 'function') setCookies = headers.getSetCookie()
  } catch {}
  if (!setCookies.length) {
    const one = headers.get('set-cookie')
    if (one) setCookies = [one]
  }
  for (const cookie of setCookies) {
    const match = String(cookie).match(/(?:^|[,;]\s*)e_hkrpg_token=([^;,\s]+)/)
    if (match?.[1]) return match[1]
  }
  return ''
}

export class MysApi {
  constructor({ fetchImpl = globalThis.fetch, timeoutMs = 30000, retryCount = 1 } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('当前 Node.js 环境没有可用的 fetch')
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.retryCount = retryCount
  }

  async request(url, options, { retryNetwork = true } = {}) {
    let lastError
    const attempts = retryNetwork ? this.retryCount + 1 : 1
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await this.fetchImpl(url, {
          ...options,
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: 'follow'
        })
        let data
        try {
          data = await response.json()
        } catch {
          const bodyText = await response.text().catch(() => '')
          throw new MysApiError(`米游社返回了非 JSON 响应（HTTP ${response.status}）`, {
            code: 'NON_JSON_RESPONSE', httpStatus: response.status,
            apiMessage: bodyText.slice(0, 160), retryable: response.status >= 500
          })
        }
        if (!response.ok) {
          throw new MysApiError(`米游社 HTTP 请求失败（${response.status}）`, {
            code: `HTTP_${response.status}`, httpStatus: response.status,
            apiMessage: data?.message || data?.msg || '', retryable: response.status >= 500 || response.status === 429
          })
        }
        return { data, response }
      } catch (error) {
        lastError = error
        const retryable = error?.retryable || error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.cause?.code === 'ECONNRESET'
        if (!retryable || attempt >= attempts - 1) break
        await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)))
      }
    }
    if (lastError instanceof MysApiError) throw lastError
    throw new MysApiError(`请求米游社失败：${lastError?.message || '网络错误'}`, {
      code: 'NETWORK_ERROR', retryable: true
    })
  }


  async loginGachaAccount(uid, cookie, regionOverride = '') {
    const normalizedCookie = String(cookie || '').split(';').map(part => part.trim()).filter(Boolean).join('; ')
    const payload = {
      game_biz: 'hkrpg_cn',
      lang: 'zh-cn',
      region: regionOverride || getStarRailRegion(uid),
      uid: String(uid)
    }
    const { data, response } = await this.request(GACHA_LOGIN_ENDPOINT, {
      method: 'POST',
      headers: {
        Origin: 'https://act.mihoyo.com',
        Referer: 'https://act.mihoyo.com/',
        'User-Agent': USER_AGENT,
        Cookie: normalizedCookie,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    }, { retryNetwork: true })

    if (Number(data?.retcode) !== 0) {
      throw new MysApiError(`星铁抽卡账号验证失败：${data?.message || data?.msg || '未知业务错误'}`, {
        code: 'GACHA_LOGIN_REJECTED', retcode: data?.retcode,
        apiMessage: data?.message || data?.msg || ''
      })
    }
    const eToken = extractEhrpgToken(response.headers)
    // StarRailUID 原实现允许接口成功但响应未下发 e_hkrpg_token 时继续使用原 Cookie。
    return {
      cookie: eToken ? `${normalizedCookie}; e_hkrpg_token=${eToken}` : normalizedCookie,
      hasEhrpgToken: Boolean(eToken),
      retcode: data.retcode
    }
  }

  async getFiveStarList({ uid, region: regionOverride, cookie, gachaType, deviceId, deviceFp, userAgent = '', maxId, versionId }) {
    if (!deviceId || !/^[a-f0-9]{13}$/i.test(String(deviceFp || ''))) {
      throw new MysApiError('缺少 Genshin DeviceManager 提供的完整 Device ID + Device FP', {
        code: 'GENSHIN_DEVICE_PROFILE_REQUIRED'
      })
    }
    const region = regionOverride || getStarRailRegion(uid)
    const params = new URLSearchParams({
      game_biz: 'hkrpg_cn',
      badge_region: region,
      badge_uid: String(uid),
      region,
      uid: String(uid),
      gacha_type: String(gachaType)
    })
    if (maxId) params.set('max_id', String(maxId))
    if (versionId) params.set('version_id', String(versionId))

    const url = `${FIVE_STAR_ENDPOINT}?${params.toString()}`
    const { data } = await this.request(url, {
      method: 'GET',
      headers: {
        Origin: 'https://act.mihoyo.com',
        Referer: 'https://act.mihoyo.com/',
        'User-Agent': userAgent || USER_AGENT,
        Cookie: cookie,
        'x-rpc-device_id': String(deviceId),
        'x-rpc-device_fp': String(deviceFp).toLowerCase(),
        'x-rpc-platform': 'pc',
        'x-rpc-jump_source': '2'
      }
    }, { retryNetwork: true })
    return data
  }
}

export default MysApi
