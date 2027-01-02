import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TreeNode } from '../../src/core/ports.ts'
import { fixture } from '../fixtures/run-fixture.ts'
import { button } from '../fixtures/mock-driver.ts'

const SECRET = 'sentinel-입력-🙂'

async function running(settings: Parameters<typeof fixture>[0] = {}, start: { physicalInput?: boolean } = {}) {
  const f = fixture(settings)
  await f.start(start)
  return f
}

test('요소를 눌러 화면이 바뀌면 VERIFIED이고 변경분을 돌려준다', async () => {
  const f = await running({ answers: [] })
  const { id, el } = await f.look()
  const result = await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  assert.equal(result.ok, true)
  assert.equal(result.observation.window.title, '메모*')
  assert.equal(f.driver.sent.length, 1)
})

test('T03 화면이 바뀌기 전의 관측 ID나 모르는 요소 ID로는 보내지 않는다', async () => {
  const f = await running()
  const old = await f.look()
  f.driver.nodes.push(button('새 단추'))
  const now = await f.look()
  assert.equal(
    (await f.act({ action: 'click', observationId: old.id, elementId: old.el('저장') })).error,
    'STALE_OBSERVATION',
  )
  f.controller.newTurn()
  assert.equal((await f.act({ action: 'click', observationId: now.id, elementId: 'e999' })).error, 'STALE_OBSERVATION')
  assert.equal(f.driver.sent.length, 0)
})

test('창이 없으면 관측과 기다리기 모두 앱을 여는 방법을 알린다', async () => {
  const f = await running()
  f.driver.windows = []
  for (const [name, args] of [
    ['observe', {}],
    ['wait', { condition: 'window_changed', timeoutMs: 100 }],
  ] as const) {
    const reply = JSON.parse(
      (await f.controller[name]({ targetId: f.controller.run!.targetId, ...args } as never)).text,
    )
    assert.equal(reply.error, 'TARGET_NOT_READY')
    assert.match(reply.next, /action open_app and appId/)
  }
})

test('T03 화면이 줄곧 똑같았으면 앞 관측 ID도 받는다', async () => {
  const f = await running()
  const old = await f.look()
  await f.look()
  await f.look()
  const result = await f.act({ action: 'click', observationId: old.id, elementId: old.el('저장') })
  assert.deepEqual([result.ok, f.driver.sent.length], [true, 1])
})

const differs: [string, (f: ReturnType<typeof fixture>) => void][] = [
  ['글자', (f) => (f.driver.texts = ['새 글자'])],
  ['요소의 자리', (f) => (f.driver.nodes[0]!.bounds = { x: 1, y: 1, width: 9, height: 9, unit: 'pixel' })],
  ['길어서 잘리는 값의 끝', (f) => (f.driver.nodes[1]!.value = `${'가'.repeat(200)}나`)],
  ['읽지 못한 부분이 있음', (f) => (f.driver.complete = false)],
]
for (const [name, change] of differs) {
  test(`T03 화면이 조금이라도 다르면 앞 관측 ID를 받지 않는다: ${name}`, async () => {
    const f = await running()
    f.driver.nodes[1]!.value = '가'.repeat(201)
    const old = await f.look()
    change(f)
    await f.look()
    const result = await f.act({ action: 'click', observationId: old.id, elementId: old.el('저장') })
    assert.deepEqual([result.error, f.driver.sent.length], ['STALE_OBSERVATION', 0])
  })
}

test('T03 바뀌었다가 되돌아온 화면, 입력을 보낸 뒤, 좌표에는 앞 관측 ID를 받지 않는다', async () => {
  const back = await running()
  const first = await back.look()
  back.driver.texts = ['잠깐']
  await back.look()
  back.driver.texts = []
  await back.look()
  const returned = await back.act({ action: 'click', observationId: first.id, elementId: first.el('저장') })
  assert.equal(returned.error, 'STALE_OBSERVATION')

  const sent = await running()
  sent.driver.onAct = () => {}
  const before = await sent.look()
  await sent.act({ action: 'click', observationId: before.id, elementId: before.el('저장') })
  sent.controller.newTurn()
  const again = await sent.act({ action: 'click', observationId: before.id, elementId: before.el('저장') })
  assert.deepEqual([again.error, sent.driver.sent.length], ['STALE_OBSERVATION', 1])

  const point = await running()
  const seen = await point.look()
  await point.look()
  const byBox = await point.act({ action: 'click', observationId: seen.id, box: [1, 1, 9, 9] })
  assert.equal(byBox.error, 'STALE_OBSERVATION')
})

const swapped: [string, string, (f: ReturnType<typeof fixture>) => void][] = [
  ['T27-01 다른 버튼으로 바뀜', 'STALE_OBSERVATION', (f) => (f.driver.nodes[0] = button('열기'))],
  ['T27-02 같은 버튼이 둘', 'AMBIGUOUS_TARGET', (f) => f.driver.nodes.push(button('저장'))],
  ['비활성으로 바뀜', 'TARGET_NOT_READY', (f) => (f.driver.nodes[0]!.enabled = false)],
  ['T27-11 창 번호가 다른 프로세스에 재사용됨', 'STALE_OBSERVATION', (f) => (f.driver.windows[0]!.pid = 999)],
  ['최소화됨', 'TARGET_NOT_READY', (f) => (f.driver.windows[0]!.minimized = true)],
]
for (const [name, code, change] of swapped) {
  test(`관측 뒤 화면이 달라지면 보내지 않는다: ${name}`, async () => {
    const f = await running()
    const { id, el } = await f.look()
    change(f)
    const result = await f.act({ action: 'click', observationId: id, elementId: el('저장') })
    assert.deepEqual([result.error, result.delivery], [code, 'not_sent'])
    assert.equal(f.driver.sent.length, 0)
  })
}

test('T27-05 드라이버가 성공이라고 해도 화면이 그대로면 성공으로 보지 않는다', async () => {
  const f = await running()
  f.driver.onAct = () => ({ delivery: 'verified' })
  const { id, el } = await f.look()
  const result = await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  assert.equal(result.ok, false)
  assert.equal(result.delivery, 'verified')
})

test('T27-06 늦게 나타나는 변화도 정해진 시간 안에서 기다려 확인한다', async () => {
  const f = await running()
  let polls = 0
  f.driver.onAct = () => {
    const original = f.driver.getTree.bind(f.driver)
    f.driver.getTree = async (id) => {
      if (++polls === 3) f.driver.nodes.push(button('메뉴'))
      return original(id)
    }
  }
  const { id, el } = await f.look()
  assert.equal((await f.act({ action: 'click', observationId: id, elementId: el('저장') })).ok, true)
})

test('T27-10 같은 화면에서 같은 조작은 3번까지만 보내고 계속되면 멈춘다', async () => {
  const f = await running()
  f.driver.onAct = () => {}
  const errors = []
  for (let i = 0; i < 5; i++) {
    const { id, el } = await f.look()
    errors.push((await f.act({ action: 'click', observationId: id, elementId: el('저장') })).error)
  }
  assert.equal(f.driver.sent.length, 3)
  assert.deepEqual(errors.slice(3), ['NOT_SUPPORTED', 'NOT_SUPPORTED'])
  assert.equal(f.controller.run?.state, 'PAUSED')
})

test('T06 한글, 영문, 이모지, 여러 줄을 그대로 전달하고 다시 읽어 확인한다', async () => {
  const f = await running({ answers: [true] })
  const { id, el } = await f.look()
  const text = '가나다 abc 🙂\n둘째 줄'
  assert.equal((await f.act({ action: 'type', observationId: id, elementId: el('본문'), text })).ok, true)
  assert.equal(f.driver.field('본문').value, text)
})

test('T27-04 글자가 빠지면 TEXT_MISMATCH이고 Enter를 보내지 않는다', async () => {
  const f = await running({ answers: [true] })
  f.driver.onAct = (r) => {
    if (r.kind === 'type') f.driver.field('본문').value = r.text.slice(0, 1)
  }
  let view = await f.look()
  const typed = await f.act({ action: 'type', observationId: view.id, elementId: view.el('본문'), text: 'abc' })
  assert.equal(typed.error, 'TEXT_MISMATCH')
  view = await f.look()
  assert.equal((await f.act({ action: 'key', observationId: view.id, keys: 'enter' })).error, 'TEXT_MISMATCH')
  assert.equal(f.driver.sent.length, 1)
})

test('T13 전달 여부를 모르면 다시 보내지 않고 새 조작을 막는다', async () => {
  for (const fail of [() => ({ delivery: 'uncertain' as const }), () => Promise.reject(new Error('끊김'))]) {
    const f = await running()
    f.driver.onAct = fail
    let view = await f.look()
    const first = await f.act({ action: 'click', observationId: view.id, elementId: view.el('저장') })
    assert.deepEqual([first.error, first.delivery], ['DELIVERY_UNKNOWN', 'uncertain'])
    view = await f.look()
    const second = await f.act({ action: 'click', observationId: view.id, elementId: view.el('본문') })
    assert.equal(second.error, 'DELIVERY_UNKNOWN')
    assert.equal(f.driver.sent.length, 1)
    assert.deepEqual(await f.controller.reserveContinuation(), { allowed: false })
  }
})

test('한 응답에서 두 번째 조작은 거부한다', async () => {
  const f = await running()
  const { id, el } = await f.look()
  await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  assert.equal(
    (await f.act({ action: 'click', observationId: id, elementId: el('저장') })).error,
    'ONE_ACTION_PER_TURN',
  )
})

test('T14 위험한 버튼은 승인받고, 거부하거나 물을 수 없으면 보내지 않는다', async () => {
  for (const [answer, sent, state] of [
    [true, 1, 'RUNNING'],
    [false, 0, 'RUNNING'],
    [undefined, 0, 'WAIT_APPROVAL'],
  ] as const) {
    const f = await running({ answers: [answer] })
    f.driver.nodes.push(button('결제'))
    const { id, el } = await f.look()
    await f.act({ action: 'click', observationId: id, elementId: el('결제') })
    assert.equal(f.driver.sent.length, sent)
    assert.equal(f.controller.run?.state, state)
    assert.match(f.asked[0]!, /메모[\s\S]*결제/)
  }
})

test('T14 승인을 기다리는 동안 화면이 바뀌거나 사용자가 멈추면 승인을 쓰지 않는다', async () => {
  for (const [change, error] of [
    [(f: ReturnType<typeof fixture>) => f.driver.nodes.push(button('금액 변경됨')), 'STALE_OBSERVATION'],
    [(f: ReturnType<typeof fixture>) => f.controller.stop(), 'SESSION_UNAVAILABLE'],
  ] as const) {
    const f = await running()
    f.driver.nodes.push(button('결제'))
    f.deps.ask = async () => {
      change(f)
      return true
    }
    const { id, el } = await f.look()
    const result = await f.act({ action: 'click', observationId: id, elementId: el('결제') })
    assert.equal(result.error, error)
    assert.equal(f.driver.sent.length, 0)
  }
})

test('T14 다른 대상, 금지 키, 암호 입력란은 거부한다', async () => {
  const f = await running()
  f.driver.nodes.push({ ...button('암호'), role: 'textfield', secure: true, value: SECRET } as TreeNode)
  assert.match((await f.controller.observe({ targetId: 'other' })).text, /POLICY_DENIED/)
  assert.match((await f.controller.observe({ targetId: 'app', mode: 'visual' })).text, /POLICY_DENIED/)
  for (const args of [
    { action: 'open_app', appId: 'other' },
    { action: 'key', keys: 'win+r' },
    { action: 'type', elementId: '암호', text: 'x' },
  ] as const) {
    const view = await f.look()
    const elementId = args.action === 'type' ? { elementId: view.el(args.elementId) } : {}
    assert.equal((await f.act({ ...args, observationId: view.id, ...elementId })).error, 'POLICY_DENIED')
  }
  assert.equal(f.driver.sent.length, 0)
})

test('T14 입력한 글자는 DB에 남지 않는다', async () => {
  const f = await running()
  const saved: string[] = []
  const { prepareAction, addEvent } = f.store
  f.store.prepareAction = (...args) => (saved.push(JSON.stringify(args)), prepareAction.apply(f.store, args))
  f.store.addEvent = (...args) => (saved.push(JSON.stringify(args)), addEvent.apply(f.store, args))
  const { id, el } = await f.look()
  await f.act({ action: 'type', observationId: id, elementId: el('본문'), text: SECRET })
  assert.equal(saved.length, 1)
  assert.doesNotMatch(saved.join(), /sentinel/)
})

test('실제 입력을 허용하지 않은 실행에서는 드래그를 보내지 않고 안내한다', async () => {
  for (const [physicalInput, sent] of [
    [false, 0],
    [true, 1],
  ] as const) {
    const f = await running({}, { physicalInput })
    const { id, el } = await f.look()
    const result = await f.act({ action: 'drag', observationId: id, elementId: el('저장'), toElementId: el('본문') })
    if (!physicalInput) assert.equal(result.error, 'PHYSICAL_INPUT_REQUIRED')
    assert.equal(f.driver.sent.length, sent)
  }
})

test('T04 box는 이미지로 관측했을 때만 창 좌표로 바꿔 보내고 창이 움직였으면 거부한다', async () => {
  for (const moved of [false, true]) {
    const f = await running({ answers: [true] })
    const { id } = await f.look()
    const box = [400, 400, 600, 600]
    assert.equal((await f.act({ action: 'click', observationId: id, box })).error, 'INVALID_ARGS')
    f.controller.newTurn()
    const reply = await f.controller.observe({ targetId: 'app', mode: 'visual' })
    assert.equal(reply.image?.mimeType, 'image/png')
    if (moved) f.driver.windows[0]!.bounds.x += 10
    const result = await f.act({ action: 'click', observationId: JSON.parse(reply.text).observationId, box })
    if (moved) assert.equal(result.error, 'STALE_OBSERVATION')
    else assert.deepEqual(f.driver.sent[0]?.request, { kind: 'click', at: { windowPoint: { x: 400, y: 300 } } })
    assert.equal(f.driver.sent.length, moved ? 0 : 1)
  }
})

test('T27-09 구조가 비면 화면으로 바꾸고, 캡처 실패는 빈 화면과 구분한다', async () => {
  const f = await running()
  f.driver.nodes = []
  const empty = await f.controller.observe({ targetId: 'app' })
  assert.ok(empty.image)
  assert.deepEqual(JSON.parse(empty.text).elements, [])
  f.driver.captureResult = new Error('실패')
  assert.match((await f.controller.observe({ targetId: 'app' })).text, /CAPTURE_FAILED/)
})

test('T16 기한이 지나면 조작하지 않고 DEADLINE으로 끝낸다', async () => {
  const f = await running({ config: { run: { maxMinutes: 1 } } })
  const { id, el } = await f.look()
  f.clock.time += 60_000
  assert.equal((await f.act({ action: 'click', observationId: id, elementId: el('저장') })).error, 'BUDGET_EXCEEDED')
  assert.equal(f.driver.sent.length, 0)
  assert.equal(f.controller.run?.state, 'DEADLINE')
})

test('T07 화면을 쓸 수 없으면 원인을 알리고 시작하지 않는다', async () => {
  const f = fixture()
  f.driver.session = { sessionReady: false, problem: 'locked' }
  await assert.rejects(f.start(), /locked/)
  assert.equal(f.controller.isActive(), false)
})

test('T10 완료는 사용자가 확인해야 끝나고, 아니라고 하면 이어 간다', async () => {
  const f = await running({ answers: [false, true] })
  const finish = async () => JSON.parse((await f.controller.finish({ reason: '저장함', evidenceIds: [] })).text)
  assert.equal((await finish()).ok, false)
  assert.equal(f.controller.run?.state, 'RUNNING')
  assert.equal((await finish()).verifiedBy, 'user')
  assert.equal(f.controller.isActive(), false)
  assert.deepEqual(await f.controller.reserveContinuation(), { allowed: false })
})

test('T11 중단하면 PAUSED가 되고 재개 전에는 어떤 도구도 조작하지 않는다', async () => {
  const f = await running()
  const { id, el } = await f.look()
  await f.controller.recordSettled(true)
  assert.deepEqual([f.controller.run?.state, f.controller.run?.stateReason], ['PAUSED', 'user'])
  assert.equal(
    (await f.act({ action: 'click', observationId: id, elementId: el('저장') })).error,
    'SESSION_UNAVAILABLE',
  )
  await f.controller.resume(f.controller.run!.runId, 'h', new Map())
  assert.equal((await f.act({ action: 'click', observationId: id, elementId: el('저장') })).error, 'STALE_OBSERVATION')
  assert.equal(f.driver.sent.length, 0)
})

test('T15 재개할 때 미확정 조작을 확인하지 않았거나 설정이 다르면 거부한다', async () => {
  const f = await running()
  await f.controller.note({ done: '열기', next: '저장' })
  f.driver.onAct = () => ({ delivery: 'uncertain' })
  const { id, el } = await f.look()
  const { actionId } = await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  f.controller.pause('user')
  const runId = f.controller.run!.runId
  await assert.rejects(f.controller.resume(runId, '다름', new Map([[actionId, true]])), /설정/)
  await assert.rejects(f.controller.resume(runId, 'h', new Map()), /먼저 확인/)
  await f.controller.resume(runId, 'h', new Map([[actionId, true]]))
  assert.equal(f.controller.run?.state, 'RUNNING')
  assert.match(f.controller.summary()!, /메모 저장.*열기.*저장/s)
})

test('T15 재개 안내에는 메모 뒤에 전달된 조작만 넣고 입력한 글자는 넣지 않는다', async () => {
  const f = await running()
  const summary = () => f.controller.summary()!
  const type = async (text: string) => {
    f.clock.time += 10
    const { id, el } = await f.look()
    return f.act({ action: 'type', observationId: id, elementId: el('본문'), text })
  }
  await type('하나')
  f.clock.time += 10
  await f.controller.note({ done: '"하나" 입력', next: '"둘째" 입력' })
  assert.match(summary(), /^Next step: "둘째" 입력$/m)
  assert.match(summary(), /^- "하나" 입력$/m, '메모를 이스케이프하지 않는다')

  await type('둘째')
  assert.doesNotMatch(summary(), /Next step/, '끝났을 수 있는 단계를 다음 단계로 알리지 않는다')
  assert.equal(summary().split('둘째').length, 2, '메모에 적힌 것 말고는 입력한 글자가 없다')
  assert.match(
    summary(),
    /Then you planned: "둘째" 입력\n[^]*already sent[^]*\n- type on textfield "본문" \(2 characters\)\n/,
  )

  f.driver.onAct = () => ({ delivery: 'not_sent', errorCode: 'TARGET_NOT_READY' })
  await type('셋')
  assert.equal(summary().match(/^- type/gm)?.length, 1)
})

test('보내기 직전에 취소하면 보내지 않는다', async () => {
  const f = await running()
  const { id, el } = await f.look()
  const result = await f.act({ action: 'click', observationId: id, elementId: el('저장') }, AbortSignal.abort())
  assert.equal(result.delivery, 'not_sent')
  assert.equal(f.driver.sent.length, 0)
  // 화면 문제로 안내하지 않는다
  assert.deepEqual([f.controller.run?.state, f.controller.run?.stateReason], ['PAUSED', 'user'])
})

test('T11 화면을 쓸 수 없어 보내지 못했으면 취소가 아니라 화면 문제로 멈춘다', async () => {
  const f = await running()
  const { id, el } = await f.look()
  f.driver.onAct = () => ({ delivery: 'not_sent', errorCode: 'SESSION_UNAVAILABLE' })
  await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  assert.deepEqual([f.controller.run?.state, f.controller.run?.stateReason], ['PAUSED', 'SESSION_UNAVAILABLE'])
})

test('T14, T27-02 이름 없는 행은 값을 보여 주며 묻고 그 행만 누른다', async () => {
  const f = await running({ answers: [true, true, true, true] })
  f.driver.onAct = () => {}
  f.driver.nodes = ['자료17', '자료18', '자료19', '자료20'].map((value) =>
    button('', { role: 'textfield', ref: `r-${value}`, value }),
  )
  const pick = async (value: string) => {
    const { id, seen } = await f.look()
    return { observationId: id, elementId: seen.elements.find((e: { value?: string }) => e.value === value).id }
  }
  // 다른 행을 차례로 누르는 것은 같은 조작의 반복이 아니다
  for (const value of ['자료18', '자료17', '자료19', '자료20']) {
    await f.act({ action: 'click', ...(await pick(value)) })
    assert.deepEqual(f.driver.sent.at(-1)?.request, { kind: 'click', at: { ref: `r-${value}` } })
    assert.match(f.asked.at(-1)!, new RegExp(`"${value}"`))
  }
  assert.equal(f.driver.sent.length, 4)

  const typed = await f.act({ action: 'type', text: '가', ...(await pick('자료18')) })
  assert.deepEqual([typed.delivery, typed.error], ['not_sent', 'AMBIGUOUS_TARGET'])
  assert.equal(f.driver.sent.length, 4)
})

test('형식이 틀린 호출이 3번 이어지면 멈춘다', async () => {
  const f = await running()
  for (let i = 0; i < 3; i++) {
    assert.equal(f.controller.run?.state, 'RUNNING')
    f.controller.newTurn()
    assert.equal((await f.act({ action: 'click', observationId: 'x' })).error, 'INVALID_ARGS')
  }
  assert.equal(f.controller.run?.state, 'PAUSED')
})

test('서로 다른 잘못은 3번 이어져도 멈추지 않고, 6번이면 멈춘다', async () => {
  const f = await running()
  const wrong = ['a', 'b', 'a', 'b', 'c']
  for (const what of wrong) f.controller.recordInvalidCall(what)
  assert.equal(f.controller.run?.state, 'RUNNING')
  f.controller.recordInvalidCall('d')
  assert.equal(f.controller.run?.state, 'PAUSED')
})

test('기다리기는 조건이 맞으면 바로, 아니면 시간이 되면 끝난다', async () => {
  const f = await running()
  await f.look()
  const wait = async (value: string) =>
    JSON.parse((await f.controller.wait({ condition: 'element_visible', value, timeoutMs: 1000 })).text)
  assert.equal((await wait('저장')).met, true)
  const before = f.clock.time
  assert.equal((await wait('없음')).met, false)
  assert.ok(f.clock.time - before <= 1300)
})

test('T06 드래그 결과를 모르면 버튼을 떼고, 떼지 못하면 실행을 멈춘다', async () => {
  const drag = async (onRelease: () => Promise<'released' | 'unsupported'>, delivery: 'uncertain' | 'verified') => {
    const f = await running({}, { physicalInput: true })
    f.driver.onAct = () => ({ delivery })
    f.driver.onRelease = onRelease
    const { id, el } = await f.look()
    const result = await f.act({ action: 'drag', observationId: id, elementId: el('저장'), toElementId: el('본문') })
    assert.equal(f.driver.sent.length, 1)
    return { error: result.error, releases: f.driver.releases, state: f.controller.run?.state }
  }
  const released = async () => 'released' as const
  assert.deepEqual(await drag(released, 'uncertain'), { error: 'DELIVERY_UNKNOWN', releases: 1, state: 'RUNNING' })
  const stuck = await drag(() => Promise.reject(new Error('못 뗌')), 'uncertain')
  assert.deepEqual(stuck, { error: 'SESSION_UNAVAILABLE', releases: 1, state: 'PAUSED' })
  // 결과를 아는 드래그 뒤에는 사용자의 버튼을 건드리지 않는다
  assert.equal((await drag(released, 'verified')).releases, 0)

  const f = await running()
  f.driver.onAct = () => ({ delivery: 'uncertain' })
  const { id, el } = await f.look()
  await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  assert.equal(f.driver.releases, 0)
})

test('T08 입력할 요소를 빠뜨리면 보내지 않고 빠진 인수를 알려 준다', async () => {
  const f = await running()
  const { id } = await f.look()
  const reply = await f.controller.act({ action: 'type', observationId: id, text: '글' })
  assert.match(JSON.stringify(reply), /INVALID_ARGS[^]*missing elementId/)
  assert.deepEqual([f.driver.sent.length, f.controller.run?.actionCount], [0, 0])
})

test('T15 같은 메모를 다시 남겨도 그 사이에 보낸 조작이 재개 안내에서 빠지지 않는다', async () => {
  const f = await running()
  const note = () => f.controller.note({ done: '"하나" 입력', next: '"둘째" 입력' })
  await note()
  f.clock.time += 10
  const { id, el } = await f.look()
  await f.act({ action: 'type', observationId: id, elementId: el('본문'), text: '둘째' })
  f.clock.time += 10
  await note()
  assert.match(f.controller.summary()!, /Then you planned: "둘째" 입력\n[^]*already sent[^]*- type on textfield "본문"/)
  f.clock.time += 10
  await f.controller.note({ done: '"둘째" 입력', next: '"셋째" 입력' })
  assert.match(f.controller.summary()!, /^Next step: "셋째" 입력$/m)
})

test('T15 재개한 뒤 이미 보낸 것과 같은 조작이면 보내기 전에 사용자에게 묻는다', async () => {
  const f = await running({ answers: [false, true, false] })
  const type = async (text: string) => {
    const { id, el } = await f.look()
    return f.act({ action: 'type', observationId: id, elementId: el('본문'), text })
  }
  const press = async () => {
    const { id, el } = await f.look()
    return f.act({ action: 'click', observationId: id, elementId: el('저장') })
  }
  const sent = () => f.driver.sent.length
  await type(' 하나')
  await type(' 둘째')
  await press()
  assert.deepEqual([sent(), f.asked.length], [3, 0], '재개하기 전에는 묻지 않는다')
  f.controller.pause('user')
  await f.controller.resume(f.controller.run!.runId, 'h', new Map())

  assert.equal((await type(' 둘째')).error, 'ALREADY_DONE')
  assert.equal(sent(), 3)
  assert.match(f.asked[0] ?? '', /이미 보낸 조작과 같음/)
  assert.equal((await type(' 셋째')).ok, true, '화면에 없는 글자는 묻지 않는다')
  assert.equal(f.asked.length, 1)
  assert.equal((await press()).ok, true, '허용하면 보낸다')
  assert.equal((await press()).ok, true, '한 번 허용한 조작은 다시 묻지 않는다')
  assert.deepEqual([sent(), f.asked.length], [6, 2])
})

test('요소는 그대로이고 글자만 바뀌어도 조작이 통한 것으로 본다', async () => {
  const f = await running()
  f.driver.texts = ['식은 12']
  f.driver.onAct = () => void (f.driver.texts = ['식은 12 +'])
  const { id, el } = await f.look()
  const result = await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  assert.deepEqual([result.ok, result.observation.texts], [true, ['식은 12 +']])

  f.driver.onAct = () => {}
  const again = await f.look()
  const nothing = await f.act({ action: 'click', observationId: again.id, elementId: again.el('저장') })
  assert.match(nothing.note, /may still have worked/)
})

test('스크롤이 한 번 헛돌면 다시 확인하게 하고, 같은 스크롤이 이어서 헛돌 때만 끝이라고 알린다', async () => {
  const f = await running()
  f.driver.onAct = () => {}
  const scroll = async (direction: 'up' | 'down', name = '저장') => {
    const { id, el } = await f.look()
    return (await f.act({ action: 'scroll', observationId: id, elementId: el(name), direction })).note
  }
  const once = /does not show that it is the end.*same scroll once more/
  const end = /twice.*most likely.*cu_finish/
  assert.match(await scroll('down'), once)
  assert.match(await scroll('down'), end)
  assert.match(await scroll('up'), once, '방향이 바뀌면 처음부터 센다')
  assert.match(await scroll('up', '본문'), once, '다른 영역일 수 있다')
  f.driver.onAct = () => void (f.driver.windows[0]!.title += '*')
  assert.equal(await scroll('up', '본문'), undefined)
  f.driver.onAct = () => {}
  assert.match(await scroll('up', '본문'), once, '움직인 뒤에는 처음부터 센다')
})

test('T27-02 내용이 같은 칸이 여럿이어도 스크롤은 같은 자리의 칸으로 보낸다', async () => {
  const cell = (ref: string, y: number) =>
    button('폴더', { ref, role: 'cell', bounds: { x: 100, y, width: 50, height: 20, unit: 'pixel' } })
  const f = await running()
  f.driver.nodes = [cell('첫 칸', 100), cell('둘째 칸', 130)]
  const { id, seen } = await f.look()
  const elementId = seen.elements[1].id
  const clicked = await f.act({ action: 'click', observationId: id, elementId })
  assert.equal(clicked.error, 'AMBIGUOUS_TARGET')
  const again = await f.look()
  await f.act({ action: 'scroll', observationId: again.id, elementId, direction: 'down' })
  const [sent] = f.driver.sent
  assert.equal(f.driver.sent.length, 1)
  assert.equal(sent?.request.kind === 'scroll' && sent.request.ref, '둘째 칸')
})

test('T27-12 실제 마우스로는 창 가장자리에 걸친 요소를 누르지 않고 스크롤하게 한다', async () => {
  const row = (name: string, y: number) =>
    button(name, { bounds: { x: 100, y, width: 100, height: 20, unit: 'pixel' as const } })
  // 창은 (50, 40)에서 800x600이라 아래 끝이 640이다
  const edge = row('끝 행', 629)
  const inside = row('안쪽 행', 600)
  const setup = async (physicalInput: boolean) => {
    const f = await running({ answers: [true] }, { physicalInput })
    f.driver.nodes = [edge, inside, row('삭제', 629), button('좌표 없음')]
    return f
  }
  const f = await setup(true)
  const go = async (
    action: 'click' | 'double_click' | 'right_click' | 'drag' | 'scroll',
    name: string,
    to?: string,
  ) => {
    const { id, el } = await f.look()
    return f.act({
      action,
      observationId: id,
      elementId: el(name),
      ...(to ? { toElementId: el(to) } : {}),
      ...(action === 'scroll' ? { direction: 'down', amount: 3 } : {}),
    })
  }
  for (const [action, name, to] of [
    ['click', '끝 행'],
    ['double_click', '끝 행'],
    ['right_click', '끝 행'],
    ['drag', '안쪽 행', '끝 행'],
    ['click', '삭제'],
  ] as const) {
    const result = await go(action, name, to)
    assert.deepEqual([result.delivery, result.error], ['not_sent', 'OUT_OF_BOUNDS'], `${action} ${name}`)
    assert.match(result.next, /scroll/i)
  }
  assert.deepEqual([f.driver.sent.length, f.asked.length], [0, 0])
  for (const [action, name] of [
    ['scroll', '끝 행'],
    ['double_click', '안쪽 행'],
    ['click', '좌표 없음'],
  ] as const) {
    await go(action, name)
    assert.equal(f.driver.sent.at(-1)?.request.kind, action)
  }
  assert.equal(f.driver.sent.length, 3)

  // 실제 마우스를 쓰지 않으면 좌표를 누르지 않는다
  const quiet = await setup(false)
  const { id, el } = await quiet.look()
  await quiet.act({ action: 'click', observationId: id, elementId: el('끝 행') })
  assert.equal(quiet.driver.sent.length, 1)

  // 관측한 뒤 창이 줄어 가장자리에 걸리면 보내기 직전에 막는다
  const late = await setup(true)
  const seen = await late.look()
  late.driver.windows[0]!.bounds.height = 572
  const result = await late.act({ action: 'click', observationId: seen.id, elementId: seen.el('안쪽 행') })
  assert.deepEqual([result.error, late.driver.sent.length], ['OUT_OF_BOUNDS', 0])
})

test('대상 없이 스크롤하면 묻거나 보내지 않고 무엇을 넣을지 알려 준다', async () => {
  const f = await running()
  f.deps.isSensitive = () => true
  const { id, el } = await f.look()
  const bare = await f.act({ action: 'scroll', observationId: id, direction: 'down', amount: 3 })
  assert.deepEqual([bare.delivery, bare.error], ['not_sent', 'INVALID_ARGS'])
  assert.match(bare.detail, /missing elementId/)
  assert.doesNotMatch(bare.detail, /missing.*direction/)
  assert.deepEqual([f.asked.length, f.driver.sent.length], [0, 0])

  f.deps.isSensitive = () => false
  f.controller.newTurn()
  await f.act({ action: 'scroll', observationId: id, elementId: el('본문'), direction: 'down', amount: 3 })
  assert.deepEqual(f.driver.sent[0]?.request, { kind: 'scroll', direction: 'down', amount: 3, ref: 'r-본문' })

  // 모델은 양을 자주 빠뜨린다. 되돌릴 수 있는 조작이라 기본값을 쓴다
  const next = await f.look()
  await f.act({ action: 'scroll', observationId: next.id, elementId: next.el('본문'), direction: 'up' })
  assert.deepEqual(f.driver.sent[1]?.request, { kind: 'scroll', direction: 'up', amount: 3, ref: 'r-본문' })
})

test('시작과 재개 때 창을 맨 위로 올리고, 올리지 못해도 계속한다', async () => {
  const f = fixture()
  f.driver.onRaise = async () => {
    throw new Error('거부')
  }
  await f.start()
  assert.equal(f.controller.run?.state, 'RUNNING')
  await f.look()
  assert.deepEqual(f.driver.raised, ['w1'], '관측할 때는 올리지 않는다')
  f.controller.pause('user')
  await f.controller.resume(f.controller.run!.runId, 'h', new Map())
  assert.deepEqual(f.driver.raised, ['w1', 'w1'])
  assert.equal(f.driver.sent.length, 0)
})

test('스크롤이 방해받았다고 드라이버가 답하면 끝으로 세지 않고, 새 화면으로 결과를 정한다', async () => {
  const f = await running()
  const scroll = async (direction: 'up' | 'down' = 'down') => {
    const { id, el } = await f.look()
    return f.act({ action: 'scroll', observationId: id, elementId: el('저장'), direction })
  }
  const interrupted = /interrupted.*does not show that it is the end.*same scroll again/
  for (const delivery of ['unverified', 'uncertain'] as const) {
    f.driver.onAct = () => ({ delivery, errorCode: 'TARGET_NOT_READY' })
    const blocked = await scroll()
    assert.deepEqual([blocked.ok, blocked.error], [false, undefined], delivery)
    assert.match(blocked.note, interrupted)
  }
  f.driver.onAct = () => {}
  assert.match((await scroll()).note, /^Sent, but nothing moved/, '방해받은 것은 헛돈 횟수에 넣지 않는다')
  f.driver.onAct = () => {
    f.driver.windows[0]!.title += '*'
    return { delivery: 'uncertain', errorCode: 'TARGET_NOT_READY' }
  }
  assert.equal((await scroll('up')).ok, true, '화면이 움직였으면 통한 것이다')
})

test('드라이버가 답하지 않은 스크롤과 방해받은 클릭은 여전히 결과를 모르는 것으로 본다', async () => {
  for (const [action, errorCode] of [
    ['scroll', undefined],
    ['click', 'TARGET_NOT_READY'],
  ] as const) {
    const f = await running()
    f.driver.onAct = () => ({ delivery: 'uncertain', ...(errorCode ? { errorCode } : {}) })
    const { id, el } = await f.look()
    const result = await f.act({ action, observationId: id, elementId: el('저장'), direction: 'down' })
    assert.equal(result.error, 'DELIVERY_UNKNOWN', action)
  }
})

test('드라이버가 보냈다고 답해도 다른 창이 덮고 있었으면 끝으로 세지 않는다', async () => {
  const run = async (physicalInput: boolean) => {
    const f = await running({}, { physicalInput })
    f.driver.onAct = () => ({ delivery: 'unverified' })
    const scroll = async () => {
      const { id, el } = await f.look()
      return f.act({ action: 'scroll', observationId: id, elementId: el('저장'), direction: 'down' })
    }
    f.driver.isCovered = true
    const notes = [(await scroll()).note, (await scroll()).note]
    f.driver.isCovered = false
    return [...notes, (await scroll()).note, (await scroll()).note]
  }
  const [first, second, third, fourth] = await run(true)
  for (const note of [first, second]) assert.match(note, /interrupted/)
  assert.match(third, /^Sent, but nothing moved/)
  assert.match(fourth, /^Nothing moved twice/)
  // 실제 마우스를 쓰지 않는 스크롤은 덮여 있어도 통하므로 보지 않는다
  assert.match((await run(false))[1]!, /^Nothing moved twice/)
})

test('방해받은 스크롤은 같은 조작을 되풀이한 횟수에 넣지 않지만 끝없이 보내지는 않는다', async () => {
  const f = await running({}, { physicalInput: true })
  f.driver.onAct = () => ({ delivery: 'unverified' })
  f.driver.isCovered = true
  const results = []
  for (let i = 0; i < 11; i += 1) {
    const { id, el } = await f.look()
    results.push(await f.act({ action: 'scroll', observationId: id, elementId: el('저장'), direction: 'down' }))
  }
  for (const r of results.slice(0, 10)) assert.match(r.note, /interrupted/)
  assert.equal(results[10].error, 'NOT_SUPPORTED')
})

test('완료 조건이 세 번 어긋나면 조건이 잘못됐을 수 있어 사용자에게 묻는다', async () => {
  const f = fixture({ answers: [true] })
  await f.controller.start({
    goal: '저장',
    doneWhen: '없는 글자',
    targetId: 'app',
    physicalInput: false,
    configHash: 'h',
    dataRoot: 'x',
    environment: 'local',
  })
  const finish = async () => JSON.parse((await f.controller.finish({ reason: '끝', evidenceIds: [] })).text)
  assert.equal((await finish()).ok, false)
  assert.equal((await finish()).ok, false)
  assert.equal(f.asked.length, 0)
  assert.equal((await finish()).ok, true)
  assert.match(f.asked[0] ?? '', /"없는 글자"은\(는\) 창에서 찾지 못했습니다/)
})

test('완료 조건은 암호 입력란의 값으로 확인하지 않는다', async () => {
  const f = fixture()
  const input = { goal: '저장', doneWhen: '비밀1', targetId: 'app', physicalInput: false }
  await f.controller.start({ ...input, configHash: 'h', dataRoot: 'x', environment: 'local' })
  Object.assign(f.driver.field('본문'), { value: '비밀1', secure: true })
  assert.equal(JSON.parse((await f.controller.finish({ reason: '끝', evidenceIds: [] })).text).ok, false)
  Object.assign(f.driver.field('본문'), { secure: false })
  assert.equal(JSON.parse((await f.controller.finish({ reason: '끝', evidenceIds: [] })).text).verifiedBy, 'code')
  assert.equal(f.controller.run?.state, 'COMPLETED')
})

test('같은 요청이 같은 오류로 되풀이되면 횟수를 알린다', async () => {
  const f = fixture()
  await f.start()
  const { id } = await f.look()
  const miss = () => {
    f.controller.newTurn()
    return f.act({ action: 'click', observationId: id, elementId: 'e99' })
  }
  assert.equal((await miss()).repeated, undefined)
  assert.match((await miss()).repeated, /^2 times/)
})

test('캡처가 잇따라 실패하면 멈추고, 한 번이라도 되면 다시 센다', async () => {
  const f = fixture()
  await f.start()
  const see = async () => JSON.parse((await f.controller.observe({ targetId: 'app', mode: 'visual' })).text)
  f.driver.captureResult = new Error('실패')
  for (let i = 0; i < 4; i++) assert.equal((await see()).error, 'CAPTURE_FAILED')
  f.driver.captureResult = {}
  assert.equal((await see()).ok, true)
  f.driver.captureResult = new Error('실패')
  for (let i = 0; i < 4; i++) await see()
  assert.equal(f.controller.run?.state, 'RUNNING')
  await see()
  assert.deepEqual([f.controller.run?.state, f.controller.run?.stateReason], ['PAUSED', 'CAPTURE_FAILED'])
})
