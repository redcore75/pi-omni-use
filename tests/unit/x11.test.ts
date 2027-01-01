import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findCookie, pidsOfClass, releaseMouseX11 } from '../../src/adapters/x11/client.ts'

const field = (value: string) => Buffer.concat([Buffer.from([0, value.length]), Buffer.from(value)])
const entry = (family: number, address: string, display: string, data: string, name = 'MIT-MAGIC-COOKIE-1') =>
  Buffer.concat([Buffer.from([family >> 8, family & 255]), ...[address, display, name, data].map(field)])
const cookie = (...entries: Buffer[]) => findCookie(Buffer.concat(entries), '1', 'pc')?.toString()

test('인증 파일에서 이 PC와 화면에 맞는 값을 고른다', () => {
  const wild = entry(65535, '', '', 'wild')
  assert.equal(cookie(entry(256, 'pc', '0', 'other'), wild, entry(256, 'pc', '1', 'mine')), 'mine')
  assert.equal(cookie(entry(256, 'old', '1', 'other'), wild), 'wild')
  assert.equal(cookie(entry(256, 'pc', '1', 'x', 'XDM-AUTHORIZATION-1')), undefined)
  assert.equal(cookie(), undefined)
  assert.equal(findCookie(entry(256, 'pc', '1', 'mine').subarray(0, 12), '1', 'pc'), undefined)
})

test('다른 PC의 화면이나 화면이 없으면 연결하지 않고 실패로 답한다', async () => {
  for (const DISPLAY of [undefined, '', 'remote:0', 'localhost:10.0', ':0/../x']) {
    assert.equal(await releaseMouseX11({ DISPLAY }, 1000), false)
    await assert.rejects(pidsOfClass({ DISPLAY }, 'memo', 1000))
  }
})
