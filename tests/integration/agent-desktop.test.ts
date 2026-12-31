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
        app: { windows: { path: 'C:\\앱\\Memo.exe' }, macos: { bundleId: 'com.x.memo' }, x11: { wmClass: 'memo' } },
      },
    ],
    capturePath: () => join(dir, 'cap.png'),
    imageSize: async () => ({ widthPx: 200, heightPx: 100 }),
    pidsOfClass: async (wmClass) => new Set(wmClass === 'memo' ? pids : []),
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
  assert.deepEqual(
    calls().map((c) => c.args),
    [
      ['--headed', 'drag', '--from', 'a', '--to', 'b'],
      ['click', '@s1:e1'],
    ],
  )
})

test('중립 키 표기를 OS에 맞게 바꾼다', async (t) => {
  const reply = { '*': sent('delivered_verified') }
  const key: ActionRequest = { kind: 'key', keys: 'primary+shift+z' }
  const [mac, win] = [setup(t, reply, 'darwin'), setup(t, reply)]
  await Promise.all([mac.act(key), win.act(key)])
  assert.equal(mac.calls()[0]?.args[1], 'cmd+shift+z')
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
  })
  const result = await driver.call(['version'], { deadlineMs: 20_000 })
  assert.ok(result.kind === 'answer' && result.ok)
  assert.equal((result.data as { version: string }).version, DRIVER_VERSION)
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

  const win = setup(t, reply)
  writeFileSync(join(win.dir, 'cap.png'), shadowed)
  await win.driver.capture('w-1', { deadlineMs: 5000 })
  assert.deepEqual(readFileSync(join(win.dir, 'cap.png')), shadowed)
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

test('macOS와 X11에서 목록이 스크롤을 거부하면 감싼 스크롤 영역으로 한 번만 보낸다', async (t) => {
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

  // 보냈을 수도 있으면 다시 보내지 않는다
  const unsure = await run('darwin', failed('ACTION_NOT_SUPPORTED', 'delivery_uncertain'), ...nested)
  assert.deepEqual([unsure.result.delivery, unsure.to], ['uncertain', ['list']])
  // 같은 요소가 둘이면 어느 영역인지 알 수 없다
  const twins = await run('darwin', refused, area('a', list), area('b', list))
  assert.deepEqual([twins.result.errorCode, twins.to], ['NOT_SUPPORTED', ['list']])
  const win = await run('win32', refused, ...nested)
  assert.deepEqual([win.result.errorCode, win.to], ['NOT_SUPPORTED', ['list']])
})

test('releaseAll은 버튼을 떼지 못하면 성공으로 답하지 않는다', async () => {
  const create = (releaseMouse?: () => Promise<boolean>) =>
    new AgentDesktopDriver({
      ...{ command: 'x', home: 'x', targets: [], platform: 'darwin', env: {}, capturePath: () => '' },
      imageSize: async () => ({ widthPx: 1, heightPx: 1 }),
      ...(releaseMouse ? { releaseMouse } : {}),
    })
  const options = { deadlineMs: 1000 }
  assert.equal(await create().releaseAll(options), 'unsupported')
  assert.equal(await create(async () => true).releaseAll(options), 'released')
  await assert.rejects(create(async () => false).releaseAll(options), { code: 'DRIVER_FAILED' })
})
