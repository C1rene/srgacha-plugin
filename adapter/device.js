import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { getStarRailRegion } from '../model/constants.js'

const GENSHIN_DEVICE_MANAGER_PATH = path.join(
  process.cwd(), 'plugins', 'genshin', 'model', 'device', 'DeviceManager.js'
)

export function extractLtuid(cookie = '') {
  const match = String(cookie).match(/(?:^|[;\s&])(?:ltuid_v2|account_id_v2|ltuid|account_id|stuid)=(\d+)/i)
  return match?.[1] || ''
}

function isOverseaContext({ isOs, server, region, uid } = {}) {
  if (typeof isOs === 'boolean') return isOs
  const serverText = String(server || region || '')
  if (/^(?:os_|prod_official_|prod_gf_(?:us|usa|eu|eur|jp|sg|asia|cht|tw|hk|kr))/i.test(serverText)) return true
  return /^[6-9]/.test(String(uid || ''))
}

function buildDeviceUserAgent(profile = {}) {
  const fingerprint = String(profile.deviceFingerprint || '')
  const parts = fingerprint.split('/')
  if (!profile.deviceModel || parts.length < 4 || !parts[3]) return ''
  const model = parts[1] || profile.deviceModel
  const build = parts[3]
  const androidVersion = profile.androidVersion || '13'
  return `Mozilla/5.0 (Linux; Android ${androidVersion}; ${model} ${build} ; wv)AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/104.0.5112.97 Mobile Safari/537.36 miHoYoBBS/2.102.1`
}

async function loadDeviceManager(managerPath = GENSHIN_DEVICE_MANAGER_PATH) {
  let module
  try {
    module = await import(pathToFileURL(managerPath).href)
  } catch (error) {
    throw new Error(`无法加载 Genshin DeviceManager（${managerPath}）：${error.message}`)
  }
  const DeviceManager = module.default || module.DeviceManager
  if (typeof DeviceManager?.getForAccount !== 'function') {
    throw new Error('当前 Genshin 插件未提供 DeviceManager.getForAccount 接口，请更新 genshin 插件')
  }
  return DeviceManager
}

/**
 * 设备信息只从 Genshin DeviceManager 获取。
 * srgacha 不读取 Genshin Redis/数据库的内部键，不修补半套缓存，也不生成或缓存 Device ID/FP。
 */
export async function resolveGenshinDeviceInfo({
  cookie = '',
  ltuid = '',
  uid = '',
  region = '',
  game = 'sr',
  server = '',
  biz = '',
  isOs,
  deviceManager,
  managerPath
} = {}) {
  const resolvedLtuid = String(ltuid || extractLtuid(cookie) || '').trim()
  if (!/^\d{4,12}$/.test(resolvedLtuid)) {
    throw new Error('无法确定当前米游社账号 ltuid，不能从 Genshin DeviceManager 获取账号设备档案')
  }

  const resolvedGame = ['gs', 'sr', 'zzz', 'bh3', 'bh2', 'wd', 'bbs'].includes(game) ? game : 'sr'
  const overseas = isOverseaContext({ isOs, server, region, uid })
  const resolvedServer = String(server || (
    resolvedGame === 'sr'
      ? (region || getStarRailRegion(uid))
      : (overseas ? 'os_usa' : 'cn_gf01')
  ))
  const defaultBiz = resolvedGame === 'sr'
    ? (overseas ? 'hkrpg_global' : 'hkrpg_cn')
    : resolvedGame === 'zzz'
      ? (overseas ? 'nap_global' : 'nap_cn')
      : (overseas ? 'hk4e_global' : 'hk4e_cn')
  const resolvedBiz = String(biz || defaultBiz)
  const resolvedUid = String(uid || resolvedLtuid)
  const manager = deviceManager || await loadDeviceManager(managerPath)

  let record
  try {
    record = await manager.getForAccount(resolvedLtuid, String(cookie || ''), {
      game: resolvedGame,
      uid: resolvedUid,
      server: resolvedServer,
      biz: resolvedBiz,
      isOs: overseas
    })
  } catch (error) {
    throw new Error(`Genshin DeviceManager 获取 ltuid:${resolvedLtuid} 设备档案失败：${error.message}`)
  }

  const profile = record?.profile
  const deviceId = String(record?.deviceId || '')
  const deviceFp = String(record?.deviceFp || '').toLowerCase()
  if (!deviceId || !/^[a-f0-9]{13}$/.test(deviceFp) || !profile) {
    throw new Error(`Genshin DeviceManager 未返回 ltuid:${resolvedLtuid} 的完整 Device ID + Device FP + 设备画像`)
  }
  if (String(profile.deviceId || '') !== deviceId || String(profile.deviceFp || '').toLowerCase() !== deviceFp) {
    throw new Error(`Genshin DeviceManager 返回的 ltuid:${resolvedLtuid} 设备画像与 Device ID/FP 不匹配`)
  }

  return {
    ltuid: resolvedLtuid,
    deviceId,
    deviceFp,
    profile,
    bindInfo: profile,
    userAgent: buildDeviceUserAgent(profile),
    deviceIdSource: 'genshin_device_manager',
    deviceFpSource: 'genshin_device_manager',
    devicePairSource: 'genshin_device_manager'
  }
}

export { buildDeviceUserAgent }
export default resolveGenshinDeviceInfo
