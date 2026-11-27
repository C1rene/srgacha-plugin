import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { extractLtuid, resolveGenshinDeviceInfo, buildDeviceUserAgent } from '../adapter/device.js'

const profile = {
  profileId: 'profile-123',
  ltuid: '123456',
  deviceId: 'genshin-device-id-123',
  deviceFp: 'abcdef0123456',
  deviceName: 'Sony Xperia 1 V',
  deviceModel: 'XQ-DQ72',
  androidVersion: '14',
  deviceFingerprint: 'Sony/pdx234/pdx234:14/67.1.A.2.220/067001A002220:user/release-keys'
}

test('从 v1/v2 Cookie 中提取 Genshin 账号 ltuid', () => {
  assert.equal(extractLtuid('ltoken=x; ltuid=123456; cookie_token=y;'), '123456')
  assert.equal(extractLtuid('ltoken_v2=x; ltuid_v2=234567; cookie_token_v2=y;'), '234567')
  assert.equal(extractLtuid('account_id=654321; cookie_token=y;'), '654321')
  assert.equal(extractLtuid('cookie_token=y;'), '')
})

test('通过部署路径动态加载 Genshin DeviceManager 模块', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'srgacha-device-manager-'))
  const managerPath = path.join(tempRoot, 'DeviceManager.mjs')
  const source = `const profile = ${JSON.stringify(profile)}; export default { async getForAccount(ltuid, cookie, options) { globalThis.__srgachaManagerCall = { ltuid, cookie, options }; return { ltuid, deviceId: profile.deviceId, deviceFp: profile.deviceFp, profile }; } };`
  await fs.writeFile(managerPath, source, 'utf8')
  try {
    const result = await resolveGenshinDeviceInfo({
      ltuid: '123456',
      uid: '100820596',
      region: 'prod_gf_cn',
      game: 'sr',
      managerPath
    })
    assert.equal(result.deviceId, profile.deviceId)
    assert.equal(result.deviceFp, profile.deviceFp)
    assert.equal(globalThis.__srgachaManagerCall.ltuid, '123456')
    assert.equal(globalThis.__srgachaManagerCall.options.game, 'sr')
  } finally {
    delete globalThis.__srgachaManagerCall
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('通过 Genshin DeviceManager 按 ltuid 获取完整且成对的设备档案', async () => {
  let call
  const result = await resolveGenshinDeviceInfo({
    cookie: 'ltuid=123456;cookie_token=x;',
    uid: '100820596',
    region: 'prod_gf_cn',
    game: 'sr',
    deviceManager: {
      async getForAccount(...args) {
        call = args
        return { ltuid: '123456', deviceId: profile.deviceId, deviceFp: profile.deviceFp, profile }
      }
    }
  })

  assert.equal(call[0], '123456')
  assert.equal(call[1], 'ltuid=123456;cookie_token=x;')
  assert.deepEqual(call[2], {
    game: 'sr',
    uid: '100820596',
    server: 'prod_gf_cn',
    biz: 'hkrpg_cn',
    isOs: false
  })
  assert.equal(result.ltuid, '123456')
  assert.equal(result.deviceId, profile.deviceId)
  assert.equal(result.deviceFp, profile.deviceFp)
  assert.equal(result.profile, profile)
  assert.equal(result.deviceIdSource, 'genshin_device_manager')
  assert.equal(result.deviceFpSource, 'genshin_device_manager')
  assert.equal(result.devicePairSource, 'genshin_device_manager')
  assert.match(result.userAgent, /Android 14/)
  assert.match(result.userAgent, /pdx234/)
})

test('Passport exchange 使用 Genshin DeviceManager 的账号级设备档案', async () => {
  let call
  const result = await resolveGenshinDeviceInfo({
    ltuid: '123456',
    uid: '600820596',
    game: 'bbs',
    server: 'os_usa',
    biz: 'hk4e_global',
    isOs: true,
    deviceManager: {
      async getForAccount(...args) {
        call = args
        return { ltuid: '123456', deviceId: profile.deviceId, deviceFp: profile.deviceFp, profile }
      }
    }
  })
  assert.equal(call[0], '123456')
  assert.deepEqual(call[2], {
    game: 'bbs',
    uid: '600820596',
    server: 'os_usa',
    biz: 'hk4e_global',
    isOs: true
  })
  assert.equal(result.deviceId, profile.deviceId)
  assert.equal(result.deviceFp, profile.deviceFp)
})

test('缺少 ltuid 时拒绝回退到事件对象或本地生成设备身份', async () => {
  await assert.rejects(
    resolveGenshinDeviceInfo({
      cookie: 'cookie_token=x;',
      deviceManager: { async getForAccount() { throw new Error('should not be called') } }
    }),
    /无法确定当前米游社账号 ltuid/
  )
})

test('Genshin DeviceManager 没有返回完整配对时拒绝继续请求', async () => {
  await assert.rejects(
    resolveGenshinDeviceInfo({
      ltuid: '123456',
      deviceManager: {
        async getForAccount() {
          return { deviceId: profile.deviceId, deviceFp: '', profile: { ...profile, deviceFp: '' } }
        }
      }
    }),
    /未返回.*完整 Device ID \+ Device FP/
  )
})

test('Genshin DeviceManager 返回的画像与 ID/FP 不一致时拒绝混配', async () => {
  await assert.rejects(
    resolveGenshinDeviceInfo({
      ltuid: '123456',
      deviceManager: {
        async getForAccount() {
          return { deviceId: profile.deviceId, deviceFp: profile.deviceFp, profile: { ...profile, deviceId: 'other-device-id' } }
        }
      }
    }),
    /设备画像与 Device ID\/FP 不匹配/
  )
})

test('设备 UA 从 Genshin 返回的设备画像生成', () => {
  assert.match(buildDeviceUserAgent(profile), /Android 14/)
  assert.match(buildDeviceUserAgent(profile), /pdx234/)
  assert.match(buildDeviceUserAgent({}), /^$/)
})
