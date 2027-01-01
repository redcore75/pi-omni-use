import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Point, TreeNode } from '../../src/core/ports.ts'
import { button } from '../fixtures/mock-driver.ts'
import { fixture } from '../fixtures/run-fixture.ts'

type Fixture = ReturnType<typeof fixture>
async function running(start: { physicalInput?: boolean } = {}, settings: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(settings)
  await f.start(start)
  return f
}
const state = (f: Fixture) => [f.controller.run?.state, f.controller.run?.stateReason]
const press = async (f: Fixture) => {
  const { id, el } = await f.look()
  return f.act({ action: 'click', observationId: id, elementId: el('저장') })
}
const locked = { sessionReady: false, problem: 'locked' } as const

test('T30 관측마다 화면을 저장하고 암호 입력란이 보이면 저장하지 않는다', async () => {
  const f = await running()
  await f.look()
  assert.equal(f.storage.trees.length, 1)
  assert.match(f.storage.trees[0] ?? '', /저장/)
  f.driver.nodes.push({ ...button('암호'), role: 'textfield', value: 'sentinel', secure: true } as TreeNode)
  await f.look()
  assert.equal(f.storage.trees.length, 1)
})

test('T30 관측을 저장하지 못하면 멈춘다', async () => {
  const f = await running()
  f.storage.full = true
  const { text } = await f.controller.observe({ targetId: 'app' })
  assert.equal(JSON.parse(text).error, 'STORAGE_UNAVAILABLE')
  assert.deepEqual(state(f), ['PAUSED', 'STORAGE_UNAVAILABLE'])
})

test('T30 조작한 뒤 저장하지 못해도 보낸 결과는 확정하고 멈춘다', async () => {
  const f = await running()
  f.driver.onAct = () => {
    f.driver.windows[0]!.title += '*'
    f.storage.full = true
  }
  const result = await press(f)
  assert.deepEqual([result.delivery, result.error], ['verified', 'STORAGE_UNAVAILABLE'])
  assert.deepEqual(state(f), ['PAUSED', 'STORAGE_UNAVAILABLE'])
  assert.deepEqual(f.store.unknownActions(f.controller.run!.runId), [])
})

test('T30 실패한 조작의 앞뒤와 완료할 때의 화면은 지우지 않는다', async () => {
  const f = await running({}, { answers: [false] })
  f.driver.onAct = () => {}
  await press(f)
  const run = f.controller.run!.runId
  const kept = () => f.store.artifacts(run).filter((a) => a.protected).length
  assert.equal(kept(), 2)
  f.driver.texts = ['다른 화면']
  await f.look()
  assert.equal(kept(), 2)
  await f.controller.finish({ reason: '끝', evidenceIds: [] })
  assert.equal(kept(), 3)
})

test('로그에는 도구 이름, 시간, 오류 코드만 남는다', async () => {
  const f = await running()
  await f.look()
  await f.act({ action: 'type', observationId: '없음', elementId: 'e1', text: 'sentinel' })
  assert.deepEqual(
    f.storage.logs.map((l) => [l.event, l.code]),
    [
      ['observe', undefined],
      ['act', 'STALE_OBSERVATION'],
    ],
  )
  assert.doesNotMatch(JSON.stringify(f.storage.logs), /sentinel|저장/)
})

test('T12 모델 서버 장애는 3번까지만 다시 요청하게 하고 넘으면 멈춘다', async () => {
  const f = await running()
  for (let i = 0; i < 3; i++) {
    assert.equal(f.controller.modelFailed(), true)
    assert.equal(f.controller.run?.state, 'RETRY_WAIT')
    f.controller.modelRetried()
    assert.equal(f.controller.run?.state, 'RUNNING')
  }
  assert.equal(f.controller.modelFailed(), false)
  assert.deepEqual(state(f), ['PAUSED', 'model_error'])
})

test('T12 답을 받으면 횟수를 되돌리고, Pi가 다시 요청하지 않으면 멈춘다', async () => {
  const f = await running()
  f.controller.modelFailed()
  f.controller.modelRetried()
  f.controller.modelAnswered()
  assert.equal(f.controller.run?.transientRetries, 0)
  f.controller.modelFailed()
  await f.controller.recordSettled(false)
  assert.deepEqual(state(f), ['PAUSED', 'model_error'])
})

test('T12 기다리는 동안 사용자가 중단하면 user이고, 컨텍스트가 넘치면 Compact로 간다', async () => {
  const stopped = await running()
  stopped.controller.modelFailed()
  await stopped.controller.recordSettled(true)
  stopped.controller.modelRetried()
  assert.deepEqual(state(stopped), ['PAUSED', 'user'])

  const full = await running()
  full.controller.modelFailed()
  full.controller.compactStarted()
  assert.equal(full.controller.run?.state, 'COMPACTING')
})

test('T31 주기 검사가 오래 끊겼으면 절전에서 돌아온 것으로 보고 멈춘다', async () => {
  const f = await running()
  await f.controller.heartbeat()
  f.clock.time += 20_000
  await f.controller.heartbeat()
  assert.equal(f.controller.run?.state, 'RUNNING')
  f.clock.time += 31_000
  await f.controller.heartbeat()
  assert.deepEqual(state(f), ['PAUSED', 'slept'])
  assert.equal(await f.controller.canOfferResume(), true)
})

test('T31 깨어난 직후 주기 검사보다 먼저 온 조작도 보내지 않는다', async () => {
  const f = await running()
  const { id, el } = await f.look()
  await f.controller.heartbeat()
  f.clock.time += 31_000
  const result = await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  assert.deepEqual([result.error, f.driver.sent.length], ['SESSION_UNAVAILABLE', 0])
  assert.deepEqual(state(f), ['PAUSED', 'slept'])
})

test('T31 잠기면 멈추고, 풀린 뒤에만 이어 갈지 물을 수 있다', async () => {
  const f = await running()
  f.driver.session = locked
  await f.controller.heartbeat()
  assert.deepEqual(state(f), ['PAUSED', 'locked'])
  assert.equal(await f.controller.canOfferResume(), false)
  f.driver.session = { sessionReady: true }
  assert.equal(await f.controller.canOfferResume(), true)
})

test('T31 조작하다가 잠긴 것을 알아도 이유는 locked다', async () => {
  const f = await running()
  f.driver.onAct = () => {
    f.driver.session = locked
    return { delivery: 'not_sent', errorCode: 'SESSION_UNAVAILABLE' }
  }
  await press(f)
  assert.deepEqual(state(f), ['PAUSED', 'locked'])
})

test('T31 사용자가 멈춘 실행은 잠기거나 잠들었다 깨도 묻지 않는다', async () => {
  const f = await running()
  await f.controller.heartbeat()
  f.controller.pause('user')
  f.driver.session = locked
  f.clock.time += 60_000
  await f.controller.heartbeat()
  f.driver.session = { sessionReady: true }
  await f.controller.heartbeat()
  assert.deepEqual(state(f), ['PAUSED', 'user'])
  assert.equal(await f.controller.canOfferResume(), false)
})

/** 읽을 때마다 차례로 돌려준다. 마지막 값은 되풀이한다 */
const mouse = (f: Fixture, ...places: Point[]) => {
  let n = 0
  f.driver.pointer = async () => places[Math.min(n++, places.length - 1)]!
  return () => n
}
const at = (x: number): Point => ({ x, y: 0 })

test('T27-07 보내기 전에 사용자가 마우스를 움직이면 보내지 않고 멈춘다', async () => {
  const f = await running({ physicalInput: true })
  mouse(f, at(0), at(30))
  const result = await press(f)
  assert.deepEqual([result.error, result.delivery, f.driver.sent.length], ['USER_TAKEOVER', 'not_sent', 0])
  assert.deepEqual(state(f), ['PAUSED', 'USER_TAKEOVER'])
})

test('T27-07 보낸 뒤에 움직이면 결과를 확정하고 멈춘다. 드라이버가 옮긴 것은 세지 않는다', async () => {
  const f = await running({ physicalInput: true })
  mouse(f, at(0), at(0), at(500), at(530))
  const result = await press(f)
  assert.deepEqual([result.error, result.delivery, result.ok], ['USER_TAKEOVER', 'verified', false])
  assert.deepEqual(state(f), ['PAUSED', 'USER_TAKEOVER'])
  assert.deepEqual(f.store.unknownActions(f.controller.run!.runId), [])

  const quiet = await running({ physicalInput: true })
  mouse(quiet, at(0), at(3), at(500), at(502))
  assert.equal((await press(quiet)).ok, true)
  assert.equal(quiet.controller.run?.state, 'RUNNING')
})

test('T27-07 실제 마우스를 쓰지 않는 실행은 사용자가 PC를 함께 써도 멈추지 않는다', async () => {
  const f = await running()
  const reads = mouse(f, at(0), at(300), at(600), at(900))
  assert.equal((await press(f)).ok, true)
  assert.equal(reads(), 0)
})

test('T27-07 마우스 위치를 읽지 못하면 움직였다고 보지 않는다', async () => {
  const f = await running({ physicalInput: true })
  f.driver.pointer = async () => Promise.reject(new Error('없음'))
  assert.equal((await press(f)).ok, true)
})

const zoom = async (f: Fixture, region: number[], mode?: 'auto' | 'structure' | 'visual') =>
  JSON.parse((await f.controller.observe({ targetId: 'app', region, ...(mode ? { mode } : {}) })).text)

test('T04 region은 모델이 마지막으로 본 이미지에서 자르고, 누르는 자리도 그 이미지로 계산한다', async () => {
  const f = await running()
  f.driver.nodes = []
  await zoom(f, [500, 500, 1000, 1000])
  const seen = await zoom(f, [0, 0, 500, 500])
  assert.match(seen.image, /only this region/)
  assert.deepEqual(f.crops, [
    { x: 800, y: 600, width: 800, height: 600 },
    { x: 800, y: 600, width: 400, height: 300 },
  ])
  let sent: unknown
  f.driver.onAct = (request) => void (sent = request)
  f.deps.ask = async () => true
  await f.act({ action: 'click', observationId: seen.observationId, box: [0, 0, 1000, 1000] })
  assert.deepEqual(sent, { kind: 'click', at: { windowPoint: { x: 500, y: 375 } } })
})

test('T04 창 크기가 바뀌었으면 창 전체에서 자르고, 잘못된 region은 거부한다', async () => {
  const f = await running()
  await zoom(f, [500, 500, 1000, 1000])
  f.driver.captureResult = { widthPx: 1000, heightPx: 1000 }
  await zoom(f, [0, 0, 100, 100])
  assert.deepEqual(f.crops.at(-1), { x: 0, y: 0, width: 100, height: 100 })
  for (const region of [
    [500, 0, 100, 100],
    [0, 0, 1, 1],
  ])
    assert.equal((await zoom(f, region)).error, 'INVALID_ARGS')
  f.controller.newTurn()
  const g = await running()
  assert.equal((await zoom(g, [0, 0, 500, 500], 'structure')).error, 'INVALID_ARGS')
})
