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

function setup(t: TestContext, reply: object, platform: NodeJS.Platform = 'win32', env: NodeJS.ProcessEnv = {}) {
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
    data: [windowRow('w-1', 'memo.exe'), windowRow('w-2', 'other.exe'), windowRow('w-3', 'memo')],
  }
  const list = async (platform: NodeJS.Platform, more: object = {}) => {
    const { driver } = setup(t, { 'list-windows': windows, ...more }, platform)
    return (await driver.listWindows('app', { deadlineMs: 10_000 })).map((w) => w.id)
  }
  assert.deepEqual(await list('win32'), ['w-1'])
  assert.deepEqual(await list('linux'), ['w-3'])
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
