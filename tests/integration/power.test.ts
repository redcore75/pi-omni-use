import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keepAwakeWith, osKeepAwake } from '../../src/adapters/power.ts'

const node = (code: string, startMs = 5000) => keepAwakeWith(process.execPath, ['-e', code], startMs)

test('T31 보조 프로그램이 준비됐다고 할 때만 막은 것으로 본다', async () => {
  const good = await node("console.log('ready'); process.stdin.resume()")()
  assert.ok(good.held)
  await good.hold.release()
  await good.hold.release()
  assert.equal((await node("console.log('failed')")()).held, false)
  assert.equal((await node('process.exit(1)')()).held, false)
  assert.equal((await node('setInterval(() => {}, 1000)', 300)()).held, false)
  assert.equal((await keepAwakeWith('없는 프로그램', [])()).held, false)
})

test('T31 지원하지 않는 OS에서는 없다', () => {
  assert.equal(osKeepAwake('darwin', {}), undefined)
  assert.equal(osKeepAwake('linux', {}), undefined)
})

test('T31 실제 Windows에서 켜고 푼다', { skip: process.platform !== 'win32' && 'Windows 전용' }, async () => {
  const result = await osKeepAwake('win32', process.env)!()
  assert.ok(result.held)
  await result.hold.release()
})
