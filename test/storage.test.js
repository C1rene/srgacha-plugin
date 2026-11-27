import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { GachaStorage } from '../model/storage.js'
import { emptyGachaData } from '../model/constants.js'

test('抽卡存储只管理抽卡记录，不再提供设备信息管理或 meta.json', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'srgacha-storage-'))
  const storage = new GachaStorage('12345', '100820596', root)

  assert.equal(typeof storage.getDeviceCredentials, 'undefined')
  assert.equal(typeof storage.getDeviceId, 'undefined')
  assert.equal('metaFile' in storage, false)

  await storage.write(emptyGachaData('100820596'))
  assert.equal(await storage.exists(), true)
  await assert.rejects(
    fs.access(path.join(root, 'data', '12345', '100820596', 'meta.json'))
  )
  await fs.rm(root, { recursive: true, force: true })
})
