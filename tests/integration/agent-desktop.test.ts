import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentDesktopDriver, bundledDriver, DRIVER_VERSION } from '../../src/adapters/drivers/agent-desktop.ts'
import { decodePng, encodePng } from '../../src/adapters/png.ts'
import type { ActionRequest } from '../../src/core/ports.ts'

const script = fileURLToPath(new URL('../fixtures/fake-agent-desktop.mjs', import.meta.url))
const sent = (delivery: string) => ({ ok: true, data: { disposition: { delivery } } })
const failed = (code: string, delivery = 'not_delivered') => ({ ok: false, error: { code, disposition: { delivery } } })
const windowRow = (id: string, app_name: string) => ({
  id,
  app_name,
  pid: 7,
  title: '제목',
  visible: true,
  minimized: false,
  is_focused: true,
  bounds: { x: 0, y: 0, width: 100, height: 50 },
})

function setup(
  t: TestContext,
  reply: object,
  platform: NodeJS.Platform = 'win32',
  env: NodeJS.ProcessEnv = {},
  pids: number[] = [],
  lock: 'locked' | 'unlocked' | 'unknown' = 'unlocked',
  more: { pidAt?: () => Promise<number | undefined>; launch?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'omni 드라이버 '))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const log = join(dir, 'log')
  const driver = new AgentDesktopDriver({
    command: process.execPath,
    prefix: [script],
    home: join(dir, 'home'),
    platform,
    env: {
      ...process.env,
      DISPLAY: ':9',
      XDG_SESSION_TYPE: 'x11',
      ...env,
      FAKE_LOG: log,
      FAKE_REPLY: JSON.stringify(reply),
    },
    targets: [
      {
        id: 'app',
        kind: 'desktop',
        app: {
          windows: { path: 'C:\\앱\\Memo.exe' },
          macos: { bundleId: 'com.x.memo' },
          x11: { wmClass: 'memo', ...(more.launch ? { launch: more.launch } : {}) },
        },
      },
    ],
    ...(more.pidAt ? { pidAt: more.pidAt } : {}),
    capturePath: () => join(dir, 'cap.png'),
    imageSize: async () => ({ widthPx: 200, heightPx: 100 }),
    pidsOfClass: async (wmClass) => new Set(wmClass === 'memo' ? pids : []),
    screenLock: async () => lock,
  })
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { args: string[]; stdin: string; home: string })
      : []
  const act = (request: ActionRequest, physicalInput = false, deadlineMs = 10_000) =>
    driver.act('w-1', request, { requestId: 'r', physicalInput, deadlineMs })
  return { dir, driver, calls, act }
}
const click: ActionRequest = { kind: 'click', at: { ref: '@s1:e1' } }

test('전달 결과를 계약 값으로 바꾸고, 모르는 값과 없는 값은 uncertain이다', async (t) => {
  const cases: [object, string][] = [
    [sent('delivered_verified'), 'verified'],
    [sent('delivered_unverified'), 'unverified'],
    [sent('delivery_uncertain'), 'uncertain'],
    [sent('새 값'), 'uncertain'],
    [{ ok: true, data: {} }, 'uncertain'],
    [failed('STALE_REF'), 'not_sent'],
    [failed('TIMEOUT', 'delivery_uncertain'), 'uncertain'],
  ]
  const got = await Promise.all(cases.map(async ([reply]) => (await setup(t, { '*': reply }).act(click)).delivery))
  assert.deepEqual(
    got,
    cases.map(([, want]) => want),
  )
})

test('X11에서 접근성 요소가 없는 자리는 대상 앱의 창일 때만 실제 마우스로 한 번 누른다', async (t) => {
  const at = { windowPoint: { x: 10, y: 20 } }
  const row = { ...windowRow('w-1', 'memo'), bounds: { x: 100, y: 50, width: 100, height: 50 } }
  const click = async (code: string, pid: number | undefined, physical: boolean, delivery?: string) => {
    const replies = { 'mouse-click': failed(code, delivery), 'list-windows': { ok: true, data: [row] } }
    const s = setup(t, replies, 'linux', {}, [], 'unlocked', { pidAt: async () => pid })
    const { errorCode } = await s.act({ kind: 'click', at }, physical)
    return [errorCode, s.calls().filter((c) => c.args.includes('mouse-click')).length]
  }
  assert.deepEqual(await click('ACTION_NOT_SUPPORTED', 7, false), ['PHYSICAL_INPUT_REQUIRED', 1])
  assert.deepEqual(await click('ACTION_NOT_SUPPORTED', 8, true), ['TARGET_NOT_READY', 1])
  assert.deepEqual(await click('ACTION_NOT_SUPPORTED', undefined, true), ['TARGET_NOT_READY', 1])
  assert.deepEqual(await click('ACTION_NOT_SUPPORTED', 7, true), ['NOT_SUPPORTED', 2])
  assert.deepEqual(await click('ACTION_NOT_SUPPORTED', 7, true, 'delivery_uncertain'), ['NOT_SUPPORTED', 1])
  assert.equal((await click('STALE_REF', 7, true))[1], 1)

  const s = setup(
    t,
    { 'mouse-click': failed('ACTION_NOT_SUPPORTED'), 'list-windows': { ok: true, data: [row] } },
    'linux',
    {},
    [],
    'unlocked',
    { pidAt: async () => 7 },
  )
  await s.act({ kind: 'right_click', at }, true)
  assert.deepEqual(s.calls().at(-1)?.args, ['--headed', 'mouse-click', '--button', 'right', '--xy=110,70'])
})

test('X11 앱은 설정에 적은 실행 이름으로 연다', async (t) => {
  const app = async (launch?: string) => {
    const s = setup(t, { launch: sent('delivered_unverified') }, 'linux', {}, [], 'unlocked', launch ? { launch } : {})
    await s.driver.openApp('app', { requestId: 'r', physicalInput: false, deadlineMs: 5000 })
    const args = s.calls().at(-1)?.args ?? []
    return args[args.indexOf('--app') + 1]
  }
  assert.deepEqual([await app(), await app('org.memo.Memo')], ['memo', 'org.memo.Memo'])
})

test('T13 시간 초과, 비정상 종료, 깨진 응답은 uncertain이다', async (t) => {
  const run = (reply: string, ms: number) => setup(t, { '*': reply }).act(click, false, ms)
  const got = await Promise.all([run('hang', 700), run('crash', 10_000), run('garbage', 10_000)])
  assert.deepEqual(
    got.map((r) => r.delivery),
    ['uncertain', 'uncertain', 'uncertain'],
  )
})

test('실행 파일을 시작하지 못하면 not_sent이고 조회는 오류를 던진다', async (t) => {
  const { dir } = setup(t, {})
  const options = {
    command: join(dir, '없는 파일.exe'),
    home: dir,
    platform: 'win32' as const,
    env: {},
    targets: [],
    capturePath: () => '',
    imageSize: async () => ({ widthPx: 1, heightPx: 1 }),
    screenLock: async () => 'unlocked' as const,
  }
  const driver = new AgentDesktopDriver(options)
  const result = await driver.act('w', click, { requestId: 'r', physicalInput: false, deadlineMs: 1000 })
  assert.deepEqual([result.delivery, result.errorCode], ['not_sent', 'DRIVER_FAILED'])
  await assert.rejects(driver.getTree('w', { deadlineMs: 1000 }), { code: 'DRIVER_FAILED' })
})

test('T14 입력 텍스트는 stdin으로만 보내고 인수와 쉘에 넣지 않는다', async (t) => {
  const { act, calls, dir } = setup(t, { '*': sent('delivered_verified') })
  const text = '한글 "$(whoami)" & 🙂\n둘째 줄'
  await act({ kind: 'type', text, ref: '@s1:e2' })
  const [call] = calls()
  assert.deepEqual(call?.args, ['type', '@s1:e2', '--stdin'])
  assert.equal(call?.stdin, text)
  assert.equal(call?.home, join(dir, 'home'))
})

test('실제 입력을 허용한 실행에서만 --headed를 쓴다', async (t) => {
  const { act, calls } = setup(t, { '*': sent('delivered_verified') })
  const drag: ActionRequest = { kind: 'drag', from: { ref: 'a' }, to: { ref: 'b' } }
  for (const request of [
    drag,
    { kind: 'focus_window' },
    { kind: 'double_click', at: { ref: 'a' } },
  ] as ActionRequest[]) {
    assert.equal((await act(request)).errorCode, 'PHYSICAL_INPUT_REQUIRED')
  }
  assert.equal(calls().length, 0)
  await act(drag, true)
  await act(click)
  // 드라이버가 제품의 제한보다 먼저 끝나야 버튼을 누른 채 강제 종료되지 않는다
  const budget = calls()[0]?.args.at(-1)
  assert.ok(Number(budget) > 5000 && Number(budget) <= 8500, budget)
  assert.deepEqual(
    calls().map((c) => c.args),
    [
      ['--headed', 'drag', '--from', 'a', '--to', 'b', '--timeout-ms', budget],
      ['click', '@s1:e1'],
    ],
  )
})

test('T31 macOS는 보내기 직전에 잠금을 묻고, 잠겼으면 보내지 않는다', async (t) => {
  const status = (state: string) => ({ ok: true, data: { session: { state } } })
  const reply = { '*': sent('delivered_verified') }
  const [free, held, broken] = [
    setup(t, { ...reply, status: status('active') }, 'darwin'),
    setup(t, { ...reply, status: status('screen_locked') }, 'darwin'),
    setup(t, { ...reply, status: 'crash' }, 'darwin'),
  ]
  const results = await Promise.all([free.act(click), held.act(click), broken.act(click)])
  assert.deepEqual(
    results.map((r) => [r.delivery, r.errorCode]),
    [
      ['verified', undefined],
      ['not_sent', 'SESSION_UNAVAILABLE'],
      ['verified', undefined],
    ],
  )
  assert.deepEqual(
    held.calls().map((c) => c.args),
    [['status']],
  )
})

test('T31 Linux는 잠겼다고 할 때만 막는다', async (t) => {
  const reply = { '*': sent('delivered_verified') }
  const acts = (['locked', 'unknown', 'unlocked'] as const).map((lock) =>
    setup(t, reply, 'linux', {}, [], lock).act(click),
  )
  assert.deepEqual(
    (await Promise.all(acts)).map((r) => r.delivery),
    ['not_sent', 'verified', 'verified'],
  )
})

test('중립 키 표기를 OS에 맞게 바꾼다', async (t) => {
  const reply = { '*': sent('delivered_verified') }
  const key: ActionRequest = { kind: 'key', keys: 'primary+shift+z' }
  const [mac, win] = [setup(t, reply, 'darwin'), setup(t, reply)]
  await Promise.all([mac.act(key), win.act(key)])
  assert.equal(mac.calls().at(-1)?.args[1], 'cmd+shift+z')
  assert.equal(win.calls()[0]?.args[1], 'ctrl+shift+z')
})

test('등록한 앱의 창만 돌려준다', async (t) => {
  const windows = {
    ok: true,
    data: [windowRow('w-1', 'memo.exe'), windowRow('w-2', 'other.exe'), { ...windowRow('w-3', 'python3.12'), pid: 77 }],
  }
  const list = async (platform: NodeJS.Platform, more: object = {}) => {
    const { driver } = setup(t, { 'list-windows': windows, ...more }, platform)
    return (await driver.listWindows('app', { deadlineMs: 10_000 })).map((w) => w.id)
  }
  assert.deepEqual(await list('win32'), ['w-1'])
  // X11은 실행 파일 이름이 아니라 WM_CLASS가 맞는 프로세스로 고른다
  const x11 = setup(t, { 'list-windows': windows }, 'linux', {}, [77]).driver
  assert.deepEqual(
    (await x11.listWindows('app', { deadlineMs: 10_000 })).map((w) => w.id),
    ['w-3'],
  )
  assert.deepEqual(await list('linux'), [])
  assert.deepEqual(await list('darwin', { 'list-apps': { ok: true, data: [{ bundle_id: 'com.y', pid: 7 }] } }), [])
  await assert.rejects(setup(t, {}).driver.listWindows('unknown', { deadlineMs: 1000 }))
})

test('트리에서 조작할 수 있는 요소를 읽고 비활성, 화면 밖, 암호를 구분한다', async (t) => {
  const node = (role: string, more: object = {}) => ({ role, name: role, ref_id: `@s:${role}`, ...more })
  const tree = {
    role: 'window',
    children: [
      { role: 'group', children: [node('button', { states: ['disabled'], native_id: 'ok' })] },
      node('textfield', { value: '값', states: ['offscreen'] }),
      node('securetextfield'),
    ],
  }
  const { driver } = setup(t, { snapshot: { ok: true, data: { complete: true, tree } } })
  const got = await driver.getTree('w-1', { deadlineMs: 10_000 })
  assert.equal(got.complete, true)
  assert.deepEqual(
    got.nodes.map((n) => [n.role, n.enabled, n.visible, n.secure ?? false, n.nativeId, n.value]),
    [
      ['button', false, true, false, 'ok', undefined],
      ['textfield', true, false, false, undefined, '값'],
      ['securetextfield', true, true, true, undefined, undefined],
    ],
  )
})

test('T07 권한 없음과 Wayland를 구분한다', async (t) => {
  const status = (state: string) => ({
    status: {
      ok: true,
      data: { permissions: { accessibility: { state }, screen_recording: { state: 'not_required' } } },
    },
  })
  const problem = async (s: ReturnType<typeof setup>) => (await s.driver.capabilities({ deadlineMs: 10_000 })).problem
  assert.equal(await problem(setup(t, status('granted'))), undefined)
  assert.equal(await problem(setup(t, status('denied'))), 'permission')
  const locked = {
    status: { ok: true, data: { ...status('granted').status.data, session: { state: 'screen_locked' } } },
  }
  assert.equal(await problem(setup(t, locked, 'darwin')), 'locked')
  const wayland = setup(t, status('granted'), 'linux', { XDG_SESSION_TYPE: 'wayland' })
  assert.equal(await problem(wayland), 'wayland')
  assert.equal(wayland.calls().length, 0)
})

test('D01 npm으로 설치한 드라이버가 전역 설치 없이 JSON으로 버전을 답한다', async (t) => {
  const { dir } = setup(t, {})
  const driver = new AgentDesktopDriver({
    command: bundledDriver(),
    home: join(dir, 'home'),
    platform: process.platform,
    env: process.env,
    targets: [],
    capturePath: () => '',
    imageSize: async () => ({ widthPx: 1, heightPx: 1 }),
    screenLock: async () => 'unlocked' as const,
  })
  const result = await driver.call(['version'], { deadlineMs: 20_000 })
  assert.ok(result.kind === 'answer' && result.ok)
  assert.equal((result.data as { version: string }).version, DRIVER_VERSION)
})

test('T07 권한이 더 높은 앱은 화면 문제와 구분하고 조작을 보내지 않은 것으로 답한다', async (t) => {
  const s = setup(t, { '*': failed('PERM_DENIED') }, 'win32')
  await assert.rejects(s.driver.getTree('w-1', { deadlineMs: 5000 }), { code: 'ACCESS_DENIED' })
  const { delivery, errorCode } = await s.act(click)
  assert.deepEqual([delivery, errorCode], ['not_sent', 'ACCESS_DENIED'])
})

test('T07 Windows에서 화면이 잠겼거나 확인하지 못하면 드라이버를 부르지 않는다', async (t) => {
  const reply = { '*': sent('delivered_verified') }
  for (const lock of ['locked', 'unknown'] as const) {
    const s = setup(t, reply, 'win32', {}, [], lock)
    const caps = await s.driver.capabilities({ deadlineMs: 5000 })
    assert.deepEqual([caps.sessionReady, caps.problem], [false, lock === 'locked' ? 'locked' : 'lock_unknown'])
    for (const query of [
      s.driver.listWindows('app', { deadlineMs: 5000 }),
      s.driver.getTree('w-1', { deadlineMs: 5000 }),
      s.driver.capture('w-1', { deadlineMs: 5000 }),
    ])
      await assert.rejects(query, { code: 'SESSION_UNAVAILABLE' })
    const requests: ActionRequest[] = [
      click,
      { kind: 'click', at: { windowPoint: { x: 1, y: 1 } } },
      { kind: 'type', text: '글', ref: 'x' },
      { kind: 'key', keys: 'enter' },
      { kind: 'scroll', direction: 'down', amount: 1, ref: 'x' },
      { kind: 'drag', from: { ref: 'x' }, to: { ref: 'y' } },
      { kind: 'focus_window' },
    ]
    for (const request of requests) {
      const { delivery, errorCode } = await s.act(request, true)
      assert.deepEqual([delivery, errorCode], ['not_sent', 'SESSION_UNAVAILABLE'], request.kind)
    }
    const opened = await s.driver.openApp('app', { requestId: 'r', physicalInput: true, deadlineMs: 5000 })
    assert.deepEqual([opened.delivery, opened.errorCode], ['not_sent', 'SESSION_UNAVAILABLE'])
    assert.deepEqual(s.calls(), [])
  }
  // 다른 OS는 드라이버의 답을 쓴다
  const mac = setup(t, reply, 'darwin', {}, [], 'unknown')
  assert.equal((await mac.act(click)).delivery, 'verified')
})

test('T04 macOS 캡처는 그림자를 잘라 낸 파일을 돌려준다', async (t) => {
  const bounds = { x: 0, y: 0, width: 100, height: 50 }
  const reply = { 'list-windows': { ok: true, data: [{ id: 'w-1', bounds }] }, screenshot: { ok: true, data: {} } }
  const [width, height] = [212, 162]
  const data = Buffer.alloc(width * height * 4)
  for (let y = 38; y < 88; y++) for (let x = 56; x < 156; x++) data.set([1, 2, 3, 255], (y * width + x) * 4)
  const shadowed = encodePng({ width, height, channels: 4, data })

  const mac = setup(t, reply, 'darwin')
  writeFileSync(join(mac.dir, 'cap.png'), shadowed)
  const { path } = await mac.driver.capture('w-1', { deadlineMs: 5000 })
  const image = decodePng(readFileSync(path))
  assert.deepEqual([image.width, image.height], [100, 50])

  data.fill(0)
  writeFileSync(join(mac.dir, 'cap.png'), encodePng({ width, height, channels: 4, data }))
  await assert.rejects(mac.driver.capture('w-1', { deadlineMs: 5000 }), { code: 'CAPTURE_FAILED' })

  const x11 = setup(t, reply, 'linux')
  writeFileSync(join(x11.dir, 'cap.png'), shadowed)
  await x11.driver.capture('w-1', { deadlineMs: 5000 })
  assert.deepEqual(readFileSync(join(x11.dir, 'cap.png')), shadowed)
})

test('T04 Windows 캡처는 창 범위에 맞춘 파일을 돌려주고, 맞출 수 없으면 거부한다', async (t) => {
  const bounds = { x: 0, y: 0, width: 100, height: 50 }
  const reply = { 'list-windows': { ok: true, data: [{ id: 'w-1', bounds }] }, screenshot: { ok: true, data: {} } }
  const win = setup(t, reply)
  const shot = (width: number, height: number) =>
    writeFileSync(
      join(win.dir, 'cap.png'),
      encodePng({ width, height, channels: 4, data: Buffer.alloc(width * height * 4, 255) }),
    )
  shot(84, 42)
  const { path } = await win.driver.capture('w-1', { deadlineMs: 5000 })
  const image = decodePng(readFileSync(path))
  assert.deepEqual([image.width, image.height], [100, 50])
  assert.deepEqual([image.data[7 * 4], image.data[8 * 4]], [0, 255])
  shot(212, 162)
  await assert.rejects(win.driver.capture('w-1', { deadlineMs: 5000 }), { code: 'CAPTURE_FAILED' })
})

test('창 활성화의 성공 응답은 not_delivered여도 보내지 않은 것으로 보지 않는다', async (t) => {
  const answer = (ok: boolean) => ({
    'focus-window': {
      ok,
      data: ok ? { disposition: { delivery: 'not_delivered' } } : null,
      ...(ok ? {} : { error: { code: 'WINDOW_NOT_FOUND', disposition: { delivery: 'not_delivered' } } }),
    },
  })
  const good = await setup(t, answer(true)).act({ kind: 'focus_window' }, true)
  assert.deepEqual([good.delivery, good.errorCode], ['unverified', undefined])
  const bad = await setup(t, answer(false)).act({ kind: 'focus_window' }, true)
  assert.deepEqual([bad.delivery, bad.errorCode], ['not_sent', 'STALE_OBSERVATION'])
})

test('이미 켜진 앱을 여는 성공 응답은 not_delivered여도 보내지 않은 것으로 보지 않는다', async (t) => {
  const open = (reply: object) =>
    setup(t, { launch: reply }).driver.openApp('app', { requestId: 'r', physicalInput: false, deadlineMs: 5000 })
  const running = await open(sent('not_delivered'))
  assert.deepEqual([running.delivery, running.errorCode], ['unverified', undefined])
  const missing = await open(failed('APP_NOT_FOUND'))
  assert.deepEqual([missing.delivery, missing.errorCode], ['not_sent', 'STALE_OBSERVATION'])
})

test('창 올리기는 한 번만 요청하고, 드라이버가 거부하면 알린다', async (t) => {
  const good = setup(t, { 'focus-window': { ok: true, data: { disposition: { delivery: 'not_delivered' } } } })
  await good.driver.raise('w-1', { deadlineMs: 5000 })
  const args = good.calls().map((c) => c.args)
  assert.equal(args.length, 1)
  for (const arg of ['--headed', 'focus-window', 'w-1']) assert.ok(args[0]?.includes(arg), arg)
  const error = { code: 'WINDOW_NOT_FOUND', disposition: { delivery: 'not_delivered' } }
  const bad = setup(t, { 'focus-window': { ok: false, error } })
  await assert.rejects(bad.driver.raise('w-1', { deadlineMs: 5000 }), { code: 'TARGET_NOT_READY' })
})

test('Windows의 화면 제어 입력은 입력란을 활성화한 뒤 한 번만 보내고, 활성화하지 못하면 보내지 않는다', async (t) => {
  const focused = { ok: true, data: { disposition: { delivery: 'not_delivered' } } }
  const type: ActionRequest = { kind: 'type', text: '비밀 글', ref: '@s1:e1' }
  const run = async (reply: object, platform: NodeJS.Platform, physical: boolean, ms = 10_000) => {
    const s = setup(
      t,
      { 'focus-window': focused, focus: { ok: true, data: {} }, type: sent('delivered_verified'), ...reply },
      platform,
    )
    const { delivery, errorCode } = await s.act(type, physical, ms)
    const names = s.calls().map((c) => c.args.find((a) => !a.startsWith('--')))
    return { delivery, errorCode, names: names.filter((name) => name !== 'status') }
  }
  const [good, background, mac, refused, lost, slow, rejected, unknown] = await Promise.all([
    run({}, 'win32', true),
    run({}, 'win32', false),
    run({}, 'darwin', true),
    run({ 'focus-window': failed('WINDOW_NOT_FOUND') }, 'win32', true),
    run({ focus: failed('STALE_REF') }, 'win32', true),
    run({ 'focus-window': 'hang' }, 'win32', true, 4000),
    run({ type: failed('ACTION_FAILED') }, 'win32', true),
    run({ type: sent('delivery_uncertain') }, 'win32', true),
  ])
  assert.deepEqual(good, { delivery: 'verified', errorCode: undefined, names: ['focus-window', 'focus', 'type'] })
  assert.deepEqual([background.names, mac.names], [['type'], ['type']])
  assert.deepEqual(refused, { delivery: 'not_sent', errorCode: 'STALE_OBSERVATION', names: ['focus-window'] })
  assert.deepEqual(lost, { delivery: 'not_sent', errorCode: 'STALE_OBSERVATION', names: ['focus-window', 'focus'] })
  assert.deepEqual(slow, { delivery: 'not_sent', errorCode: 'TARGET_NOT_READY', names: ['focus-window'] })
  assert.deepEqual(rejected, {
    delivery: 'not_sent',
    errorCode: 'TARGET_NOT_READY',
    names: ['focus-window', 'focus', 'type'],
  })
  assert.deepEqual(unknown, { delivery: 'uncertain', errorCode: undefined, names: ['focus-window', 'focus', 'type'] })
})

test('목록이나 막대가 스크롤을 거부하면 감싼 스크롤 영역으로 한 번만 보낸다', async (t) => {
  const bounds = { x: 0, y: 0, width: 50, height: 500 }
  const list = { role: 'table', name: '목록', ref_id: 'list', bounds }
  const area = (id: string, ...children: object[]) => ({ role: 'scrollarea', ref_id: id, children })
  const tree = (...children: object[]) => ({ ok: true, data: { complete: true, tree: { role: 'window', children } } })
  const failed = (code: string, delivery: string) => ({ ok: false, error: { code, disposition: { delivery } } })
  const sent = { ok: true, data: { disposition: { delivery: 'delivered_unverified' } } }
  const run = async (platform: NodeJS.Platform, refusal: object, ...children: object[]) => {
    const s = setup(t, { snapshot: tree(...children), 'scroll list': refusal, scroll: sent }, platform)
    await s.driver.getTree('w-1', { deadlineMs: 5000 })
    const result = await s.act({ kind: 'scroll', direction: 'down', amount: 3, ref: 'list' })
    return { result, to: s.calls().flatMap((c) => (c.args[0] === 'scroll' ? [c.args[1]] : [])) }
  }
  const refused = failed('ACTION_NOT_SUPPORTED', 'not_delivered')
  const nested = [area('other'), area('outer', area('inner', list))]

  for (const platform of ['darwin', 'linux'] as const) {
    const ok = await run(platform, refused, ...nested)
    assert.deepEqual([ok.result.delivery, ok.to], ['unverified', ['list', 'inner']])
  }

  // 감싼 스크롤 영역이 없으면 스크롤할 수 있다고 알리는 상위 요소로 보낸다(Thunar)
  const scrolls = (id: string, ...children: object[]) => ({
    ...{ role: 'table', ref_id: id, available_actions: ['Select', 'Scroll'], children },
  })
  const table = await run('linux', refused, scrolls('far', scrolls('near', list)))
  assert.deepEqual([table.result.delivery, table.to], ['unverified', ['list', 'near']])
  const both = await run('darwin', refused, area('area', scrolls('table', list)))
  assert.deepEqual(both.to, ['list', 'area'], '스크롤 영역이 있으면 그쪽이 먼저다')
  const same = await run('linux', failed('AMBIGUOUS_TARGET', 'not_delivered'), scrolls('table', list, list))
  assert.deepEqual(same.to, ['list', 'table'], '같은 행이 여럿이어도 감싼 영역이 하나면 보낸다')

  // 스크롤 막대를 고르면 옆에 있는 목록으로 보낸다. 목록이 둘이면 어느 쪽인지 알 수 없다
  const bar = { role: 'scrollbar', name: '', ref_id: 'list', bounds }
  const beside = await run('linux', refused, { role: 'group', children: [scrolls('table'), bar] })
  assert.deepEqual(beside.to, ['list', 'table'])
  const unclear = await run('linux', refused, { role: 'group', children: [scrolls('a'), scrolls('b'), bar] })
  assert.deepEqual([unclear.result.errorCode, unclear.to], ['NOT_SUPPORTED', ['list']])

  // 보냈을 수도 있으면 다시 보내지 않는다
  const unsure = await run('darwin', failed('ACTION_NOT_SUPPORTED', 'delivery_uncertain'), ...nested)
  assert.deepEqual([unsure.result.delivery, unsure.to], ['uncertain', ['list']])
  // 같은 요소가 둘이면 어느 영역인지 알 수 없다
  const twins = await run('darwin', refused, area('a', list), area('b', list))
  assert.deepEqual([twins.result.errorCode, twins.to], ['NOT_SUPPORTED', ['list']])
  // Windows 탐색기의 막대는 목록 안에 있다
  const win = await run('win32', refused, scrolls('table', bar))
  assert.deepEqual([win.result.delivery, win.to], ['unverified', ['list', 'table']])
  const unsureWin = await run('win32', failed('ACTION_NOT_SUPPORTED', 'delivery_uncertain'), scrolls('table', bar))
  assert.deepEqual([unsureWin.result.delivery, unsureWin.to], ['uncertain', ['list']])
})

test('releaseAll은 버튼을 떼지 못하면 성공으로 답하지 않는다', async () => {
  const create = (releaseMouse?: () => Promise<boolean>) =>
    new AgentDesktopDriver({
      ...{ command: 'x', home: 'x', targets: [], platform: 'darwin', env: {}, capturePath: () => '' },
      imageSize: async () => ({ widthPx: 1, heightPx: 1 }),
      screenLock: async () => 'unlocked' as const,
      ...(releaseMouse ? { releaseMouse } : {}),
    })
  const options = { deadlineMs: 1000 }
  assert.equal(await create().releaseAll(options), 'unsupported')
  assert.equal(await create(async () => true).releaseAll(options), 'released')
  await assert.rejects(create(async () => false).releaseAll(options), { code: 'DRIVER_FAILED' })
})

test('X11에서 형제와 달리 위치가 없는 행은 화면 밖에 있는 것으로 본다', async (t) => {
  const bounds = { x: 0, y: 0, width: 50, height: 20 }
  const row = (id: string, more: object = {}) => ({
    ...{ role: 'cell', name: id, ref_id: id, ...more },
    children: [
      { role: 'cell', name: `${id} 이름`, ref_id: `${id}-name`, ...more },
      { role: 'statictext', name: `${id} 글자`, ...more },
    ],
  })
  const button = { role: 'button', name: '위치 없는 버튼', ref_id: 'button' }
  const tree = {
    role: 'window',
    children: [{ role: 'table', ref_id: 'table', bounds, children: [row('위', { bounds }), row('밖')] }, button],
  }
  const read = async (platform: NodeJS.Platform, root: object) => {
    const s = setup(t, { snapshot: { ok: true, data: { complete: true, tree: root } } }, platform)
    const { nodes, texts } = await s.driver.getTree('w-1', { deadlineMs: 5000 })
    return [nodes.filter((n) => n.visible).map((n) => n.ref), texts]
  }
  assert.deepEqual(await read('linux', tree), [['table', '위', '위-name', 'button'], []])
  // 위치를 아예 알리지 않는 앱의 요소는 숨기지 않는다
  assert.deepEqual((await read('linux', { role: 'window', children: [row('가'), row('나')] }))[0], [
    ...['가', '가-name', '나', '나-name'],
  ])
  assert.equal((await read('darwin', tree))[0]?.length, 6)
})

test('조작할 수 없는 글자를 읽되 버튼 안의 글자, 아이콘, 숨은 글자, 암호는 뺀다', async (t) => {
  const text = (name: string, more: object = {}) => ({ role: 'statictext', name, ...more })
  const tree = {
    role: 'window',
    children: [
      text('식은 12 +'),
      text('표시는 12', { ref_id: 'e1' }),
      { role: 'button', name: '1', ref_id: 'e2', children: [text('하나')] },
      { role: 'listitem', name: '', ref_id: 'e3', children: [text('이름 없는 행의 글자')] },
      text('\uE948'),
      text('숨김', { states: ['offscreen'] }),
      text('접힘', { bounds: { x: 0, y: 0, width: 0, height: 0 } }),
      { role: 'group', states: ['secure'], children: [text('비밀')] },
    ],
  }
  const { driver } = setup(t, { snapshot: { ok: true, data: { complete: true, tree } } })
  const read = await driver.getTree('w-1', { deadlineMs: 5000 })
  assert.deepEqual(read.texts, ['식은 12 +'])
  assert.deepEqual(
    read.nodes.map((n) => [n.ref, n.name]),
    [
      ['e1', '표시는 12'],
      ['e2', '1'],
      ['e3', '이름 없는 행의 글자'],
    ],
  )
})

test('글자까지 읽기에 너무 큰 화면이면 조작할 수 있는 요소만 다시 읽는다', async (t) => {
  const { driver, calls } = setup(t, { snapshot: failed('TREE_TOO_LARGE') })
  await assert.rejects(driver.getTree('w-1', { deadlineMs: 5000 }), { code: 'OBSERVATION_INCOMPLETE' })
  assert.deepEqual(
    calls().map((c) => c.args.includes('-i')),
    [false, true],
  )
})
