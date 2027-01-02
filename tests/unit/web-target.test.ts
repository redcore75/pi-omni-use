import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserDriver } from '../../src/adapters/browser/page-driver.ts'
import { RoutingDriver } from '../../src/adapters/browser/router.ts'
import { CuError } from '../../src/core/errors.ts'
import type { WebError, WebReport } from '../../src/core/ports.ts'
import { startMessage } from '../../src/pi-adapter/prompts.ts'
import { button, MockDriver } from '../fixtures/mock-driver.ts'
import { fixture } from '../fixtures/run-fixture.ts'

const SHOP = { id: 'shop', kind: 'web', url: 'http://localhost:3000/' }
const APP = { id: 'app', kind: 'desktop', app: {} }
const error = (key: string, count = 1): WebError => ({
  kind: 'http',
  key,
  message: `HTTP 500 ${key}`,
  url: `http://localhost:3000/${key}`,
  count,
  firstAt: 1,
  lastAt: 2,
})

/** 모의 드라이버에 웹 기능을 더한다 */
function web(settings: Parameters<typeof fixture>[0] = {}) {
  const f = fixture({ ...settings, config: { targets: [APP, SHOP], ...settings.config } })
  const prepared: string[] = []
  const notes: string[] = []
  const reports: WebReport[] = []
  const prepare = { fail: undefined as Error | undefined }
  Object.assign(f.driver, {
    prepare: async (id: string) => {
      prepared.push(id)
      if (prepare.fail) throw prepare.fail
    },
    takeWebErrors: () => reports.shift() ?? { errors: [], gaps: [] },
  })
  f.deps.notify = (message) => void notes.push(message)
  const observe = async (args: object) => {
    f.controller.newTurn()
    return JSON.parse((await f.controller.observe({ targetId: 'shop', ...args } as never)).text)
  }
  return { ...f, prepared, notes, reports, prepare, observe }
}

test('T19 이유를 적은 요청만 상세 웹 테스트로 바꾸고, 앱을 관측하면 돌아간다', async () => {
  const f = web()
  await f.start({ physicalInput: true })
  assert.deepEqual(f.prepared, ['app'])
  assert.equal((await f.observe({})).error, 'POLICY_DENIED')
  assert.match((await f.observe({ mode: 'web_debug' })).detail, /reason/)
  assert.match((await f.observe({ targetId: 'app', mode: 'web_debug' })).detail, /web page/)
  await f.observe({ targetId: 'app' })
  const seen = await f.observe({ mode: 'web_debug', reason: '빈 화면 password=abcd1234' })
  assert.equal(seen.targetId, 'shop')
  assert.ok(seen.elements.length > 0)
  assert.match(f.notes[0]!, /localhost:3000[\s\S]*빈 화면 password=\[hidden\]/)
  // 페이지에는 실제 마우스를 쓰지 않는다
  assert.equal(f.controller.run?.physicalInput, false)
  await f.act({ action: 'click', observationId: seen.observationId, elementId: seen.elements[0].id })
  assert.equal(f.driver.sent[0]?.options.physicalInput, false)
  assert.equal((await f.observe({ targetId: 'app' })).targetId, 'app')
  assert.deepEqual(f.prepared, ['app', 'shop', 'app'])
  assert.equal(f.controller.run?.physicalInput, true)
})

test('T19 지금 앱을 보지도 않고 상세 웹 테스트로 바꾸지 않는다', async () => {
  const f = web()
  await f.start()
  assert.match((await f.observe({ mode: 'web_debug', reason: '공지 확인' })).detail, /targetId app/)
  assert.deepEqual(f.prepared, ['app'])
  await f.observe({ targetId: 'app' })
  assert.equal((await f.observe({ mode: 'web_debug', reason: '빈 화면' })).targetId, 'shop')
})

test('T19 설정이 manual이면 모델이 바꿀 수 없고, 등록하지 않은 대상은 거부한다', async () => {
  const f = web({ config: { browser: { detailedTest: 'manual' } } })
  await f.start()
  assert.equal((await f.observe({ mode: 'web_debug', reason: 'x' })).error, 'POLICY_DENIED')
  assert.equal((await f.observe({ targetId: 'none' })).error, 'POLICY_DENIED')
  assert.deepEqual(f.prepared, ['app'])
})

test('T19 브라우저를 켜지 못해도 앱을 조작하던 실행은 이어 가고 이유를 알린다', async () => {
  const f = web()
  await f.start()
  f.prepare.fail = new CuError('BROWSER_DEBUG_REQUIRED', 'Chrome을 설치하세요.')
  await f.observe({ targetId: 'app' })
  const failed = await f.observe({ mode: 'web_debug', reason: 'x' })
  assert.equal(failed.error, 'BROWSER_DEBUG_REQUIRED')
  assert.doesNotMatch(JSON.stringify(failed), /설치/)
  assert.deepEqual(f.notes, ['Chrome을 설치하세요.'])
  assert.equal(f.controller.run?.state, 'RUNNING')
  f.prepare.fail = undefined
  assert.equal((await f.observe({ targetId: 'app' })).ok, true)
})

test('시작할 때 브라우저를 켜지 못하면 실행을 만들지 않는다', async () => {
  const f = web()
  f.prepare.fail = new CuError('BROWSER_DEBUG_REQUIRED', 'Chrome을 설치하세요.')
  await assert.rejects(f.start(), /^Error: Chrome을 설치하세요\.$/)
  assert.deepEqual(f.store.openRuns(), [])
})

test('재개하면 시작할 때의 대상으로 돌아간다', async () => {
  const f = web()
  const { runId } = await f.start()
  await f.observe({ targetId: 'app' })
  assert.equal((await f.observe({ mode: 'web_debug', reason: 'x' })).targetId, 'shop')
  f.controller.pause('user')
  await f.controller.resume(runId, 'h', new Map())
  assert.equal(f.controller.run?.targetId, 'app')
  assert.match(f.controller.summary()!, /Target app ID: app/)
})

test('T20 새 오류는 10개까지 알리고 나머지는 건수로, 다시 난 오류는 DB에만 더한다', async () => {
  const f = web()
  const { runId } = await f.start()
  f.reports.push(
    { errors: Array.from({ length: 12 }, (_, i) => error(`e${i}`)), gaps: [{ from: 5, to: 9 }] },
    { errors: [error('e0', 3)], gaps: [] },
  )
  const seen = await f.observe({ targetId: 'app' })
  assert.equal(seen.webErrors.length, 10)
  assert.equal(seen.moreWebErrors, 2)
  assert.equal((await f.observe({ targetId: 'app' })).webErrors, undefined)
  assert.equal(f.store.webErrors(runId).find((e) => e.key === 'e0')?.count, 4)
  assert.deepEqual(f.store.webGaps(runId), [{ from: 5, to: 9 }])
})

test('관측에서 보지 않은 창으로 바꿀 수 있다', async () => {
  const f = web()
  await f.start({ physicalInput: true })
  const first = f.driver.windows[0]!
  f.driver.windows.push({ ...first, id: 'w2', title: '저장', active: false })
  f.driver.act = async (windowId) => {
    for (const w of f.driver.windows) w.active = w.id === windowId
    return { delivery: 'unverified', elapsedMs: 1 }
  }
  const { id, seen } = await f.look()
  assert.deepEqual(seen.otherWindows, [{ id: 'w2', title: '저장' }])
  // 창의 ID를 대상으로 적으면 꺼내는 방법을 알린다
  assert.match((await f.observe({ targetId: 'w2' })).detail, /not a target.*focus_window and windowId w2/)
  const moved = await f.act({ action: 'focus_window', observationId: id, windowId: 'w2' })
  assert.equal(moved.ok, true)
  assert.equal(moved.observation.window.id, 'w2')
  // 다른 조작은 본 창에만 보낸다
  const { id: now, el } = await f.look()
  const wrong = { action: 'click', observationId: now, windowId: 'w1', elementId: el('저장') } as const
  assert.equal((await f.act(wrong)).error, 'STALE_OBSERVATION')
})

test('T21 조작으로 새 창이 뜨면 알린다', async () => {
  const f = web()
  await f.start()
  f.driver.onAct = () => void f.driver.windows.push({ ...f.driver.windows[0]!, id: 'w9', title: '권한', active: false })
  const first = await f.look()
  const opened = await f.act({ action: 'click', observationId: first.id, elementId: first.el('저장') })
  assert.deepEqual(opened.newWindows, [{ id: 'w9', title: '권한' }])
  assert.match(opened.hint, /focus_window/)
  // 이미 알린 창은 되풀이하지 않는다
  f.driver.onAct = () => undefined
  f.controller.newTurn()
  const next = await f.look()
  const again = await f.act({ action: 'click', observationId: next.id, elementId: next.el('저장') })
  assert.equal(again.newWindows, undefined)
  // 조작의 결과를 확인한 뒤에 뜬 창은 다음 관측에서 알린다
  f.driver.windows.push({ ...f.driver.windows[0]!, id: 'w10', title: '늦은 창', active: false })
  const late = await f.observe({ targetId: 'app' })
  assert.deepEqual(late.newWindows, [{ id: 'w10', title: '늦은 창' }])
})

test('T25 글자가 있던 입력란에 넣으면 뒤에 붙었다고 알린다', async () => {
  const f = web()
  f.driver.nodes = [
    { ...button('수량'), role: 'textfield', value: '1' },
    { ...button('이름'), role: 'textfield', value: '' },
  ]
  f.driver.onAct = (r) => {
    const field = f.driver.nodes.find((n) => r.kind === 'type' && n.ref === r.ref)
    if (field && r.kind === 'type') field.value += r.text
    return undefined
  }
  await f.start()
  const first = await f.look()
  const type = (observationId: string, elementId: string) =>
    f.act({ action: 'type', text: '4', observationId, elementId })
  assert.match((await type(first.id, first.el('수량'))).field, /added after it/)
  f.controller.newTurn()
  const next = await f.look()
  assert.equal((await type(next.id, next.el('이름'))).field, undefined)
})

test('T25 전체 선택은 화면에 나오지 않는 것이 정상이라고 알린다', async () => {
  const f = web()
  f.driver.nodes = [{ ...button('수량'), role: 'textfield', value: '1' }]
  f.driver.onAct = () => undefined
  await f.start()
  const press = async (keys: string) => {
    f.controller.newTurn()
    const { id, el } = await f.look()
    return f.act({ action: 'key', keys, observationId: id, elementId: el('수량') })
  }
  const all = await press('Primary+A')
  // 확인한 것은 아니므로 성공으로 세지 않는다
  assert.equal(all.ok, false)
  assert.match(all.note, /never shows a selection[\s\S]*Do not click/)
  assert.match((await press('end')).note, /no change was found/)
})

test('T25 전체를 바꿔 넣었으면 값이 길거나 앱이 꾸며도 붙었다고 알리지 않는다', async () => {
  const f = web()
  f.driver.nodes = [{ ...button('수량'), role: 'textfield', value: '1' }]
  await f.start()
  for (const shown of ['가'.repeat(100), '1000 원']) {
    f.driver.onAct = () => void (f.driver.nodes[0]!.value = shown)
    f.controller.newTurn()
    const { id, el } = await f.look()
    const text = shown.replace(' 원', '')
    const reply = await f.act({ action: 'type', text, observationId: id, elementId: el('수량') })
    assert.deepEqual([reply.delivery === 'not_sent', reply.field], [false, undefined])
  }
})

test('T21 브라우저 창은 닫기만 묻지 않고, 두 번 실패하면 사용자에게 맡긴다', async () => {
  const f = web({ answers: [true] })
  f.driver.windows[0]!.browserUi = true
  f.driver.nodes = [button('사용 안함'), button('저장'), { ...button('주소창'), role: 'textfield', value: '' }]
  f.driver.onAct = () => undefined
  await f.start()
  const typed = await f.look()
  const typing = { action: 'type', observationId: typed.id, elementId: typed.el('주소창'), text: 'http://x' } as const
  assert.equal((await f.act(typing)).error, 'POLICY_DENIED')
  const first = await f.look()
  await f.act({ action: 'click', observationId: first.id, elementId: first.el('사용 안함') })
  assert.deepEqual(f.asked, [])
  const second = await f.look()
  await f.act({ action: 'click', observationId: second.id, elementId: second.el('저장') })
  assert.match(f.asked[0]!, /브라우저의 설정이나 권한/)
  assert.deepEqual([f.controller.run?.state, f.controller.run?.stateReason], ['PAUSED', 'browser_window'])
})

test('T22 앱에서 웹으로 바꾸면 처음부터 열고, 재개할 때는 하던 페이지를 닫지 않는다', async () => {
  const opened: unknown[] = []
  const browser = { prepare: async (_: string, o: { fresh?: boolean }) => void opened.push(o.fresh) }
  const isWeb = (id: string) => id === 'shop'
  const router = new RoutingDriver({
    desktop: new MockDriver(),
    browser: browser as unknown as BrowserDriver,
    isWeb,
    assist: false,
  })
  const o = { deadlineMs: 1000 }
  await router.prepare('app', o)
  await router.prepare('shop', o)
  await router.prepare('app', { ...o, fresh: false })
  await router.prepare('shop', { ...o, fresh: false })
  assert.deepEqual(opened, [true, false])
})

test('T21 브라우저 창은 모델이 고를 때만 보이고, 페이지 내용은 빼고 읽는다', async () => {
  const desktop = new MockDriver()
  desktop.windows[0]!.title = '상점 - Chrome'
  desktop.nodes = [button('주문'), button('저장 안함')]
  desktop.session = { sessionReady: false, problem: 'permission' }
  const pages: string[] = []
  const browser = {
    activeWindow: 'page:1',
    prepare: async () => {},
    capabilities: async () => ({ actions: { drag: 'yes' } }),
    listWindows: async () => [{ ...desktop.windows[0]!, id: 'page:1', title: '상점', active: true }],
    getTree: async () => ({ windowId: 'page:1', complete: true, nodes: [button('주문')], texts: [] }),
    act: async (_id: string, request: { kind: string }) => (
      pages.push(request.kind),
      { delivery: 'unverified', elapsedMs: 0 }
    ),
    takeWebErrors: () => ({ errors: [], gaps: [] }),
  } as unknown as BrowserDriver
  const isWeb = (id: string) => id === 'shop'
  const router = new RoutingDriver({ desktop, browser, isWeb, assist: true })
  const o = { deadlineMs: 1000 }
  const acting = { ...o, requestId: 'r', physicalInput: false }
  assert.equal((await router.capabilities(o)).sessionReady, false)
  await router.prepare('shop', o)
  // 화면 권한이 없어도 페이지는 다룬다
  const caps = await router.capabilities(o)
  assert.deepEqual([caps.sessionReady, caps.actions.drag], [true, 'yes'])
  const active = async () => (await router.listWindows('shop', o)).map((w) => [w.id, w.active, w.browserUi])
  assert.deepEqual(await active(), [
    ['page:1', true, undefined],
    ['w1', false, true],
  ])
  assert.equal(await router.osWindow('page:1'), 'w1')
  await router.act('page:1', { kind: 'key', keys: 'tab' }, acting)
  await router.act('w1', { kind: 'focus_window' }, acting)
  assert.deepEqual((await active())[1], ['w1', true, true])
  assert.deepEqual(
    (await router.getTree('w1', o)).nodes.map((n) => n.name),
    ['저장 안함'],
  )
  await router.act('w1', { kind: 'click', at: { ref: 'r-저장 안함' } }, acting)
  await router.act('page:1', { kind: 'focus_window' }, acting)
  assert.deepEqual((await active())[0], ['page:1', true, undefined])
  assert.deepEqual(pages, ['key', 'focus_window'])
  assert.deepEqual(
    desktop.sent.map((s) => s.request.kind),
    ['click'],
  )
  // 데스크톱을 읽지 못해도 페이지는 이어 간다
  desktop.listWindows = async () => Promise.reject(new Error('권한 없음'))
  assert.equal((await active()).length, 1)
})

test('웹 페이지를 등록했을 때만 바꾸는 방법을 알린다', () => {
  assert.doesNotMatch(startMessage('g', 'app'), /web_debug/)
  assert.match(startMessage('g', 'app', undefined, ['shop']), /web_debug: shop$/m)
})
