import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keepAwakeX11, loginLock } from '../../src/adapters/x11/session.ts'
import { caffeinateWith, holdsAssertions, keepAwakeWith, osKeepAwake } from '../../src/adapters/power.ts'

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
  assert.equal(osKeepAwake('freebsd', {}), undefined)
})

test('T31 Linux는 절전과 화면 꺼짐을 모두 막을 때만 막은 것으로 보고, 하나라도 안 되면 둘 다 푼다', async () => {
  const log: string[] = []
  const inhibit = async () => ({ held: true as const, hold: { release: async () => void log.push('절전 풂') } })
  const saver = { close: () => void log.push('화면 풂') }
  const good = await keepAwakeX11(inhibit, async () => saver)()
  assert.ok(good.held)
  await good.hold.release()
  assert.deepEqual(log.splice(0).sort(), ['절전 풂', '화면 풂'])
  const half = await keepAwakeX11(inhibit, async () => Promise.reject(new Error('없음')))()
  assert.deepEqual([half.held, log], [false, ['절전 풂']])
  const none = { held: false as const, reason: '없음' }
  assert.equal(
    await keepAwakeX11(
      async () => none,
      async () => assert.fail(),
    )(),
    none,
  )
})

test('T31 logind가 잠겼다고 할 때만 잠긴 것으로 본다', async () => {
  const read = (code: string) => loginLock({ XDG_SESSION_ID: code }, process.execPath)(4000)
  assert.equal(await read('1'), 'unknown')
  assert.equal(await loginLock({}, '/없는 프로그램')(4000), 'unknown')
})

const real = process.platform === 'win32' || process.platform === 'darwin'
test('T31 이 PC에서 실제로 켜고 푼다', { skip: !real && 'Windows와 macOS 전용' }, async () => {
  const result = await osKeepAwake(process.platform, process.env)!()
  assert.ok(result.held)
  await result.hold.release()
})

const assertions = (pid: number, ...kinds: string[]) =>
  kinds
    .map((kind) => `   pid ${pid}(caffeinate): [0x1] 00:00:01 ${kind} named: "caffeinate command-line tool"`)
    .join('\n')
const BOTH = ['PreventUserIdleSystemSleep', 'PreventUserIdleDisplaySleep']

test('T31 macOS는 이 프로세스가 절전과 화면 꺼짐을 모두 막을 때만 막은 것으로 본다', async () => {
  assert.equal(holdsAssertions(assertions(12, ...BOTH), 12), true)
  assert.equal(holdsAssertions(assertions(12, BOTH[0]!), 12), false)
  assert.equal(holdsAssertions(assertions(123, ...BOTH), 12), false)

  const stay = ['-e', 'setInterval(() => {}, 1000)']
  // macOS의 프로세스 번호는 99,998까지 올라간다
  const all = Array.from({ length: 100_000 }, (_, pid) => assertions(pid, ...BOTH)).join('\n')
  const good = await caffeinateWith(process.execPath, stay, async () => all)()
  assert.ok(good.held)
  await good.hold.release()
  assert.equal((await caffeinateWith(process.execPath, stay, async () => '', 300)()).held, false)
  assert.equal((await caffeinateWith(process.execPath, ['-e', ''], async () => '')()).held, false)
  assert.equal((await caffeinateWith('없는 프로그램', [], async () => all)()).held, false)
})
