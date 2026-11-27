import test from 'node:test'
import assert from 'node:assert/strict'
import { MysApi } from '../model/mysApi.js'

test('登录接口提取 e_hkrpg_token 并保留原 Cookie', async () => {
  let seen
  const api = new MysApi({ fetchImpl: async (url, options) => {
    seen = { url, options }
    return {
      ok: true, status: 200,
      headers: { getSetCookie: () => ['e_hkrpg_token=token-value; Path=/; HttpOnly'], get: () => null },
      async json() { return { retcode: 0, message: 'OK', data: {} } }
    }
  } })
  const result = await api.loginGachaAccount('100820596', 'ltoken=x;cookie_token=y;')
  assert.equal(result.cookie, 'ltoken=x; cookie_token=y; e_hkrpg_token=token-value')
  assert.equal(result.hasEhrpgToken, true)
  assert.equal(seen.url, 'https://api-takumi.mihoyo.com/common/badge/v1/login/account')
  assert.equal(JSON.parse(seen.options.body).uid, '100820596')
  assert.equal(seen.options.headers.Cookie, 'ltoken=x; cookie_token=y')
})

test('五星接口请求包含 StarRailUID 显式请求参数和请求头', async () => {
  let seen
  const api = new MysApi({ fetchImpl: async (url, options) => {
    seen = { url, options }
    return { ok: true, status: 200, headers: { get: () => null }, async json() { return { retcode: 0, data: { list: [] } } } }
  } })
  await api.getFiveStarList({ uid: '100820596', region: 'prod_gf_cn', cookie: 'cookie', deviceId: 'persisted-device', deviceFp: '0123456789abc', userAgent: 'Bound Android UA', gachaType: 'GachaType_AvatarUp', maxId: '123', versionId: 'v1' })
  const url = new URL(seen.url)
  assert.equal(url.origin + url.pathname, 'https://act-api-takumi.mihoyo.com/event/rpg_gacha_record/five_star_list')
  assert.equal(url.searchParams.get('game_biz'), 'hkrpg_cn')
  assert.equal(url.searchParams.get('region'), 'prod_gf_cn')
  assert.equal(url.searchParams.get('gacha_type'), 'GachaType_AvatarUp')
  assert.equal(url.searchParams.get('max_id'), '123')
  assert.equal(url.searchParams.get('version_id'), 'v1')
  assert.equal(seen.options.headers['x-rpc-device_id'], 'persisted-device')
  assert.equal(seen.options.headers['x-rpc-device_fp'], '0123456789abc')
  assert.equal(seen.options.headers['User-Agent'], 'Bound Android UA')
  assert.equal(seen.options.headers['x-rpc-platform'], 'pc')
  assert.equal(seen.options.headers.Cookie, 'cookie')
})

test('区服映射与 StarRailUID/GsCore UID 前缀规则一致', async () => {
  const { getStarRailRegion } = await import('../model/constants.js')
  assert.equal(getStarRailRegion('100820596'), 'prod_gf_cn')
  assert.equal(getStarRailRegion('600820596'), 'prod_official_usa')
  assert.equal(getStarRailRegion('800820596'), 'prod_official_asia')
})

test('账号管理插件通过 Passport exchange type 4 换取 Cookie Token', async () => {
  const { getCookieToken } = await import('../adapter/xiaoyao.js')
  let seen
  const api = {
    getUrl(type, _board, data) {
      assert.equal(type, 'exchange')
      return {
        url: 'https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange',
        headers: { 'x-rpc-device_id': 'device-123', 'x-rpc-device_fp': '0123456789abc', DS: 'signed' },
        body: JSON.stringify({
          src_token: { token: data.token, token_type: 1 },
          mid: data.mid,
          dst_token_type: data.type
        })
      }
    },
    async getAgent() { return null }
  }
  const token = await getCookieToken(
    { uid: '100820596', stuid: '123456', stoken: 'v2-stoken-value', mid: 'mid-value' },
    api,
    async (url, options) => {
      seen = { url, options }
      return { ok: true, status: 200, async json() { return { retcode: 0, data: { token: { token: 'cookie-token-value' } } } } }
    }
  )
  assert.equal(seen.url, 'https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange')
  assert.equal(seen.options.method, 'POST')
  assert.equal(seen.options.headers['x-rpc-device_id'], 'device-123')
  assert.equal(seen.options.headers['x-rpc-device_fp'], '0123456789abc')
  assert.deepEqual(JSON.parse(seen.options.body), {
    src_token: { token: 'v2-stoken-value', token_type: 1 },
    mid: 'mid-value',
    dst_token_type: 4
  })
  assert.equal(token, 'cookie-token-value')
})

test('Passport exchange type 2 返回 v2_ 前缀 token 时仍按不透明 Ltoken 接受', async () => {
  const { getLtokenByStoken } = await import('../adapter/xiaoyao.js')
  let seen
  const api = {
    getUrl(_type, _board, data) {
      return {
        url: 'https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange',
        headers: { 'x-rpc-device_id': 'device-123', DS: 'signed' },
        body: JSON.stringify({
          src_token: { token: data.token, token_type: 1 },
          mid: data.mid,
          dst_token_type: data.type
        })
      }
    },
    async getAgent() { return null }
  }
  const ltoken = await getLtokenByStoken(
    { stuid: '123456', stoken: 'v2_stoken-value', mid: 'mid-value' },
    api,
    async (url, options) => {
      seen = { url, options }
      return { ok: true, status: 200, async json() { return { retcode: 0, data: { token: { token: 'v2_exchange-ltoken-value' } } } } }
    }
  )
  assert.equal(JSON.parse(seen.options.body).dst_token_type, 2)
  assert.equal(ltoken, 'v2_exchange-ltoken-value')
})

test('五星接口缺少 Genshin 设备 ID/FP 时拒绝使用默认或本地生成标识', async () => {
  const api = new MysApi({ fetchImpl: async () => {
    throw new Error('缺少设备档案时不应发起网络请求')
  } })
  await assert.rejects(
    api.getFiveStarList({
      uid: '100820596',
      region: 'prod_gf_cn',
      cookie: 'cookie',
      deviceId: '',
      deviceFp: '',
      gachaType: 'GachaType_AvatarUp'
    }),
    error => error.code === 'GENSHIN_DEVICE_PROFILE_REQUIRED'
  )
})

test('Passport exchange type 2 缺少 token 时才报错', async () => {
  const { getLtokenByStoken } = await import('../adapter/xiaoyao.js')
  const api = {
    getUrl() {
      return {
        url: 'https://passport-api.mihoyo.com/account/ma-cn-session/app/exchange',
        headers: { 'x-rpc-device_id': 'device-123' },
        body: JSON.stringify({ dst_token_type: 2 })
      }
    },
    async getAgent() { return null }
  }
  await assert.rejects(
    getLtokenByStoken(
      { stuid: '123456', stoken: 'v2_stoken-value', mid: 'mid-value' },
      api,
      async () => ({ ok: true, status: 200, async json() { return { retcode: 0, data: { token: {} } } } })
    ),
    /未返回有效 token/
  )
})
