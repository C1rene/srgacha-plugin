import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { getStarRailRegion } from '../model/constants.js'
import { resolveGenshinDeviceInfo } from './device.js'

const XIAOYAO_ROOT = path.join(process.cwd(), 'plugins', 'xiaoyao-cvs-plugin')
const XIAOYAO_API_PATH = path.join(XIAOYAO_ROOT, 'model', 'mys', 'mihoyoApi.js')

async function loadXiaoyaoGsCfg() {
  const gsCfgPath = path.join(XIAOYAO_ROOT, 'model', 'gsCfg.js')
  if (!fs.existsSync(gsCfgPath)) {
    throw new Error('未找到账号绑定组件，请先安装并启用账号管理插件')
  }
  const module = await import(pathToFileURL(gsCfgPath).href)
  if (!module.default?.getUserStoken) {
    throw new Error('当前账号管理插件版本不提供 getUserStoken 账号读取接口')
  }
  return module.default
}

function normalizeAccountMap(accountMap) {
  // 兼容账号管理插件早期 YAML 中直接保存单条 stoken 对象的格式。
  if (accountMap?.stoken && accountMap?.stuid) {
    const key = String(accountMap.uid || accountMap.stuid)
    return { [key]: accountMap }
  }
  return accountMap || {}
}

function cachedStarRailUid(e) {
  return e?.user?._games?.sr?.uid || null
}

async function redisStarRailUid(userId) {
  try {
    return await global.redis?.get?.(`Yz:starrail:mys:qq-uid:${userId}`) || null
  } catch {
    return null
  }
}

function normalizeEntry(key, value) {
  return {
    ...(value || {}),
    uid: String(value?.uid || key),
    _key: String(key)
  }
}

function chooseStarRailEntry(entries) {
  const direct = entries.filter(item => String(item.region || '').startsWith('prod_'))
  if (direct.length === 1) return direct[0]
  if (direct.length > 1) {
    throw new Error(`检测到多个已绑定星铁 UID：${direct.map(item => item.uid).join('、')}。请在指令末尾指定 UID，例如：*wx更新抽卡记录 ${direct[0].uid}`)
  }
  throw new Error('账号管理插件的 stoken 记录中没有可识别的星铁角色区服信息。请先在账号管理插件完成星铁角色绑定/刷新 stoken，或在指令末尾指定已绑定的星铁 UID')
}


/**
 * 使用小遥当前正在使用的 Passport exchange 实现换取 Token。
 * type=2 -> Ltoken；type=4 -> Cookie Token。
 * 通过 getUrl() 复用小遥当前的 DS、app_id、client_type、设备请求头，
 * 但在此处单独发请求，避免 getData() 的调试日志意外输出 Stoken 请求体。
 */
async function exchangeStoken(entry, tokenType, api, fetchImpl) {
  if (!entry?.stoken || !entry?.stuid) throw new Error('Stoken 记录缺少 stoken/stuid')
  if (!api || typeof api.getUrl !== 'function') throw new Error('账号管理插件 exchange 客户端不可用')

  const request = api.getUrl('exchange', null, {
    token: String(entry.stoken),
    type: Number(tokenType),
    mid: entry.mid || undefined
  })
  if (!request?.url || !request?.body || !request?.headers) {
    throw new Error('无法构造 Passport exchange 请求')
  }

  let fetcher = fetchImpl
  if (typeof fetcher !== 'function') {
    try {
      fetcher = (await import('node-fetch')).default
    } catch {
      fetcher = globalThis.fetch
    }
  }
  if (typeof fetcher !== 'function') throw new Error('当前 Node.js 环境没有可用的 fetch')

  let response
  try {
    const agent = typeof api.getAgent === 'function' ? await api.getAgent() : undefined
    response = await fetcher(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      ...(agent ? { agent } : {}),
      timeout: 12000,
      signal: AbortSignal.timeout(12000),
      redirect: 'follow'
    })
  } catch (error) {
    const label = Number(tokenType) === 4 ? 'Cookie Token' : 'Ltoken'
    throw new Error(`Passport exchange 获取${label}时网络失败：${error?.message || error}`)
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`Passport exchange 返回无效 JSON（HTTP ${response.status}）`)
  }

  // Passport exchange 的 token 是不透明凭据；不能通过 v1_/v2_ 前缀判断有效性。
  // Genshin 的 MysApi 同样直接读取 data.token.token 并原样用于 Cookie。
  const tokenValue = result?.data?.token?.token
    ?? (typeof result?.data?.token === 'string' ? result.data.token : '')
  const token = typeof tokenValue === 'string' ? tokenValue.trim() : ''
  if (!response.ok || Number(result?.retcode) !== 0 || !token) {
    const label = Number(tokenType) === 4 ? 'Cookie Token' : 'Ltoken'
    const retcode = result?.retcode ?? 'N/A'
    const message = result?.message || result?.msg || '未返回有效 token'
    throw new Error(`Passport exchange 获取${label}失败（HTTP ${response.status}，retcode=${retcode}）：${message}`)
  }
  return String(token)
}

export async function getLtokenByStoken(entry, api, fetchImpl) {
  // 与 Genshin MysApi 保持一致：type=2 返回的 token 原样使用，
  // 不限定 v1_/v2_ 前缀，避免误拒绝服务端正常返回的凭据。
  return await exchangeStoken(entry, 2, api, fetchImpl)
}

export async function getCookieToken(entry, api, fetchImpl) {
  return exchangeStoken(entry, 4, api, fetchImpl)
}

async function createXiaoyaoExchangeApi(e, entry, options = {}) {
  if (!fs.existsSync(XIAOYAO_API_PATH)) {
    throw new Error('未找到小遥 Passport API 实现，请更新 xiaoyao-cvs-plugin')
  }
  const module = await import(pathToFileURL(XIAOYAO_API_PATH).href)
  const XiaoyaoApi = module.default
  if (typeof XiaoyaoApi !== 'function') {
    throw new Error('当前小遥插件版本不提供 Passport API 客户端')
  }

  // Passport exchange 使用账号级上下文；设备档案由 Genshin DeviceManager 按 ltuid 统一提供。
  const isOs = String(entry.region || '').startsWith('prod_official_') || /^[6-9]/.test(String(entry.uid || ''))
  const deviceInfo = await resolveGenshinDeviceInfo({
    ltuid: String(entry.stuid),
    game: 'bbs',
    uid: String(entry.uid || entry.stuid),
    server: isOs ? 'os_usa' : 'cn_gf01',
    biz: isOs ? 'hk4e_global' : 'hk4e_cn',
    isOs,
    deviceManager: options.deviceManager,
    managerPath: options.managerPath
  })
  const api = new XiaoyaoApi({
    user_id: String(e.user_id),
    uid: String(entry.uid),
    cookie: '',
    deviceId: deviceInfo.deviceId,
    deviceFp: deviceInfo.deviceFp,
    deviceProfile: deviceInfo.profile,
    deviceName: deviceInfo.profile.deviceName || ''
  })

  return {
    api,
    deviceId: deviceInfo.deviceId,
    deviceFp: deviceInfo.deviceFp,
    deviceInfo
  }
}

/**
 * 只读复用账号管理插件账号：读取 gsCfg.getUserStoken() 返回的 stoken 记录，
 * 使用小遥当前 Passport exchange(type=2/4) 交换 Ltoken/Cookie Token。
 * 不导入账号管理插件 User 类，不修改账号管理插件 YAML，不把 Cookie/token 保存到本插件。
 */
export async function resolveXiaoyaoAccount(e, requestedUid = null, options = {}) {
  const requireCredentials = options.requireCredentials !== false
  const gsCfg = await loadXiaoyaoGsCfg()
  const rawMap = await gsCfg.getUserStoken(String(e.user_id))
  const accountMap = normalizeAccountMap(rawMap)
  const entries = Object.entries(accountMap)
    .map(([key, value]) => normalizeEntry(key, value))
    .filter(item => item.stoken && item.stuid)

  const explicitUid = requestedUid ? String(requestedUid) : null
  const cachedUid = explicitUid ? null : (cachedStarRailUid(e) || await redisStarRailUid(e.user_id))
  const selectedUid = explicitUid || (cachedUid ? String(cachedUid) : null)
  if (entries.length === 0) {
    if (!requireCredentials && selectedUid) {
      return { uid: selectedUid, region: getStarRailRegion(selectedUid), regionName: '', stuid: '', tokenUid: '', deviceId: e?.device_id || e?.deviceId || '', cookie: '' }
    }
    throw new Error('没有找到账号管理插件已绑定的 stoken，请先完成账号管理插件账号绑定')
  }
  let selected = null
  if (selectedUid) {
    selected = entries.find(item => item.uid === selectedUid || item._key === selectedUid) || null
  }
  if (!selected && explicitUid && requireCredentials) {
    throw new Error(`账号管理插件账号数据中没有 UID ${explicitUid}，请先在账号管理插件绑定该星铁角色`)
  }
  if (selected && explicitUid && requireCredentials && selected.region && !String(selected.region).startsWith('prod_')) {
    throw new Error(`UID ${explicitUid} 在账号管理插件账号数据中不是星铁区服记录（region=${selected.region}），请检查 UID`)
  }
  if (!selected && explicitUid && !requireCredentials) {
    return { uid: explicitUid, region: getStarRailRegion(explicitUid), regionName: '', stuid: '', tokenUid: '', deviceId: e?.device_id || e?.deviceId || '', cookie: '' }
  }
  if (!selected && cachedUid) {
    const knownStarRail = entries.filter(item => String(item.region || '').startsWith('prod_'))
    if (knownStarRail.length === 1) selected = knownStarRail[0]
    else if (knownStarRail.length > 1) {
      throw new Error(`检测到多个已绑定星铁 UID：${knownStarRail.map(item => item.uid).join('、')}。请在指令末尾指定 UID`)
    }
  }
  if (!selected && !cachedUid) selected = chooseStarRailEntry(entries)
  if (!selected && !requireCredentials && selectedUid) {
    return { uid: selectedUid, region: getStarRailRegion(selectedUid), regionName: '', stuid: '', tokenUid: '', deviceId: e?.device_id || e?.deviceId || '', cookie: '' }
  }
  if (!selected) {
    throw new Error(`没有找到 UID ${selectedUid} 对应的 stoken 记录，请确认该 UID 已在账号管理插件绑定`)
  }
  if (!requireCredentials) {
    return { uid: String(selected.uid), region: selected.region || getStarRailRegion(selected.uid), regionName: selected.region_name || '', stuid: String(selected.stuid), tokenUid: String(selected.uid), deviceId: e?.device_id || e?.deviceId || '', cookie: '' }
  }

  const exchangeClient = await createXiaoyaoExchangeApi(e, selected, options)
  let cookieToken
  let ltoken
  try {
    // 与 Genshin doRefreshCk 一致，每次从当前 Stoken 重新交换两种凭据，
    // 不沿用 YAML 中可能过期或格式不同的旧 Ltoken。
    ;[ltoken, cookieToken] = await Promise.all([
      getLtokenByStoken(selected, exchangeClient.api, options.fetchImpl),
      getCookieToken(selected, exchangeClient.api, options.fetchImpl)
    ])
  } catch (error) {
    throw new Error(`UID ${selected.uid}：${error.message}`)
  }
  // Ltoken 和 Cookie Token 均要求为非空的 exchange 返回值；前缀不作版本判断。
  const cookie = `ltoken=${ltoken};ltuid=${selected.stuid};cookie_token=${cookieToken};account_id=${selected.stuid};`
  return {
    uid: String(selected.uid),
    region: String(selected.region || '').startsWith('prod_') ? selected.region : getStarRailRegion(selected.uid),
    regionName: selected.region_name || '',
    stuid: String(selected.stuid),
    tokenUid: String(selected.uid),
    deviceId: exchangeClient.deviceId,
    deviceFp: exchangeClient.deviceFp,
    cookie
  }
}
