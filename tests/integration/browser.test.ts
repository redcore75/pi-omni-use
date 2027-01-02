import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { findBrowser, launchBrowser, waitForExit } from '../../src/adapters/browser/launcher.ts'
import { BrowserDriver, type BrowserOptions } from '../../src/adapters/browser/page-driver.ts'
import { pngSize } from '../../src/adapters/png.ts'
import { CuError } from '../../src/core/errors.ts'
import type { ActionRequest, Tree } from '../../src/core/ports.ts'
import { type Site, webSite } from '../fixtures/web-site.ts'

const found = findBrowser(['chrome', 'edge'])
// 컨테이너에는 샌드박스를 켤 수 없는 곳이 있다. 시험에서만 인수를 받는다
const HEADLESS = process.env.OMNI_TEST_BROWSER_ARGS?.split(' ') ?? ['--headless=new']
const needs = { skip: found ? false : '설치된 Chrome이나 Edge가 없음' }
const options = { deadlineMs: 20_000 }
const acting = { ...options, requestId: 'r', physicalInput: false }

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'omni 웹 '))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  return dir
}

async function open(t: TestContext, path = '/', more: Partial<BrowserOptions> = {}) {
  const site = await webSite(t)
  const dir = folder(t)
  const driver = new BrowserDriver({
    targets: [{ id: 'shop', kind: 'web', url: `${site.url}${path}` }],
    allowedOrigins: [],
    browsers: ['chrome', 'edge'],
    profiles: join(dir, 'browser'),
    platform: process.platform,
    env: process.env,
    capturePath: () => join(dir, 'c.png'),
    imageSize: pngSize,
    askOrigin: async () => false,
    chooseFile: async () => undefined,
    extraArgs: HEADLESS,
    ...more,
  })
  t.after(() => driver.close())
  await driver.prepare('shop', options)
  const window = async () => {
    const all = await driver.listWindows('shop', options)
    return all.find((w) => w.active) ?? all[0]!
  }
  const look = async () => driver.getTree((await window()).id, options)
  const act = async (request: ActionRequest) => driver.act((await window()).id, request, acting)
  const ref = async (name: string) => {
    const tree = await look()
    return node(tree, name).ref
  }
  const click = async (name: string) => act({ kind: 'click', at: { ref: await ref(name) } })
  return { site, dir, driver, window, look, act, ref, click }
}

function node(tree: Tree, name: string) {
  const all = tree.nodes.filter((n) => n.name === name)
  assert.equal(all.length, 1, `${name}: ${all.length}개. ${JSON.stringify(tree.nodes.map((n) => n.name))}`)
  return all[0]!
}
const value = (tree: Tree, name: string) => node(tree, name).value
const shows = (tree: Tree, text: string) => tree.texts?.some((t) => t.includes(text)) ?? false

test('T18 켜고, 살아 있으면 다시 붙고, 남은 포트 파일과 다른 프로그램의 포트에 속지 않는다', needs, async (t) => {
  const profile = join(folder(t), '프로필')
  const launch = () => launchBrowser({ executable: found!.path, profile, deadlineMs: 20_000, extraArgs: HEADLESS })
  const first = await launch()
  t.after(() => first.child?.kill())
  assert.ok(first.child)
  const second = await launch()
  assert.deepEqual([second.endpoint, second.child], [first.endpoint, undefined])

  first.child.kill('SIGKILL')
  await waitForExit(first)
  // 다른 프로그램이 이 포트를 쓰고 있다
  const fake = createServer((_q, r) => r.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://x/devtools/browser/other' })))
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  t.after(() => fake.close())
  writeFileSync(join(profile, 'DevToolsActivePort'), `${(fake.address() as AddressInfo).port}\n/devtools/browser/mine`)
  const third = await launch()
  t.after(() => third.child?.kill())
  assert.ok(third.child)
  assert.notEqual(third.endpoint, first.endpoint)
})

test(
  'T18 디버그 모드 없이 켜진 전용 브라우저는 정상 종료하고 다시 켠다',
  { ...needs, skip: needs.skip || process.platform === 'win32' },
  async (t) => {
    const profile = join(folder(t), 'p')
    mkdirSync(profile)
    const plain = spawn(
      found!.path,
      [...HEADLESS, '--no-first-run', `--user-data-dir=${profile}`, '--remote-debugging-pipe', 'about:blank'],
      {
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      },
    )
    t.after(() => plain.kill('SIGKILL'))
    for (let i = 0; i < 100 && !lockExists(profile); i++) await new Promise((r) => setTimeout(r, 100))
    const ended = once(plain, 'exit')
    const browser = await launchBrowser({ executable: found!.path, profile, deadlineMs: 20_000, extraArgs: HEADLESS })
    t.after(() => browser.child?.kill())
    await ended
    assert.ok(browser.child)
  },
)

test('T18 켜는 도중 끝나거나 브라우저가 없으면 이유를 알리고 멈춘다', async (t) => {
  const quits = { executable: process.execPath, profile: join(folder(t), 'p'), deadlineMs: 5_000 }
  await assert.rejects(launchBrowser(quits), /BROWSER_DEBUG_REQUIRED.*종료 코드/)
  await assert.rejects(launchBrowser({ ...quits, executable: '/없음' }), /BROWSER_DEBUG_REQUIRED.*실행하지 못했습니다/)
  await assert.rejects(open(t, '/', { browsers: ['edge'], env: {}, platform: 'linux' }), /설치한 뒤/)
})

test('T18 OS마다 설정한 순서로 브라우저를 찾는다', () => {
  const has =
    (...paths: string[]) =>
    (path: string) =>
      paths.includes(path)
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }
  assert.deepEqual(findBrowser(['chrome', 'edge'], 'win32', env, has(edge)), { name: 'edge', path: edge })
  assert.equal(findBrowser(['chrome'], 'win32', env, has(edge)), undefined)
  const linux = { PATH: ['/usr/bin', '/opt/bin'].join(process.platform === 'win32' ? ';' : ':') }
  assert.equal(
    findBrowser(['chrome'], 'linux', linux, (p) => p.replaceAll('\\', '/') === '/opt/bin/chromium')?.name,
    'chrome',
  )
})

test('T18 비밀번호와 OTP는 가리고, 보이는 요소의 이름과 값만 읽는다', needs, async (t) => {
  const { look, window, driver } = await open(t)
  const tree = await look()
  assert.doesNotMatch(JSON.stringify(tree), /SECRET/)
  assert.deepEqual([node(tree, '암호').secure, node(tree, '인증번호').secure], [true, true])
  assert.deepEqual([value(tree, '이름'), value(tree, '지역'), value(tree, '동의')], ['홍', '서울', 'off'])
  assert.equal(node(tree, '품절').enabled, false)
  assert.ok(!tree.nodes.some((n) => n.name === '숨김' || n.name === '맨 아래'))
  assert.ok(shows(tree, '오늘의 상품') && shows(tree, '[Page scrolled 0%]'), JSON.stringify(tree.texts))
  const { id, title, bounds } = await window()
  assert.equal(title, '상점')
  const capture = await driver.capture(id, options)
  assert.ok(capture.widthPx > 100 && existsSync(capture.path))
  assert.deepEqual(capture.windowBounds, bounds)
  // 저장 제안과 권한 요청은 전용 프로필에서 꺼 둔다
  const saved = JSON.parse(
    readFileSync(join(capture.path, '..', 'browser', found!.name, 'Default', 'Preferences'), 'utf8'),
  )
  assert.equal(saved.credentials_enable_service, false)
})

test('T18 누르기, 입력, 선택, 날짜, 단축키, 스크롤, 끌기가 페이지에 전달된다', needs, async (t) => {
  const { look, act, ref, click, window, driver } = await open(t)
  assert.equal((await click('담기')).delivery, 'unverified')
  assert.ok(shows(await look(), '개수 1'))
  await act({ kind: 'type', ref: await ref('이름'), text: '길동\u{1F600}' })
  assert.equal(value(await look(), '이름'), '홍길동\u{1F600}')
  // 전체 선택한 뒤 입력하면 바뀐다
  await act({ kind: 'key', keys: 'primary+a' })
  await act({ kind: 'type', ref: await ref('이름'), text: '김' })
  assert.equal(value(await look(), '이름'), '김')
  // 포커스가 다른 칸에 있어도 지정한 칸에 누른다
  await ref('동의').then((box) => act({ kind: 'key', keys: 'tab', ref: box }))
  await act({ kind: 'key', keys: 'primary+a', ref: await ref('이름') })
  await act({ kind: 'key', keys: 'backspace', ref: await ref('이름') })
  assert.equal(value(await look(), '이름') ?? '', '')
  await act({ kind: 'type', ref: await ref('이름'), text: '김' })
  await act({ kind: 'type', ref: await ref('지역'), text: '부산' })
  assert.equal(value(await look(), '지역'), '부산')
  const wrong = await act({ kind: 'type', ref: await ref('지역'), text: '대구' })
  assert.deepEqual([wrong.delivery, wrong.errorCode], ['not_sent', 'INVALID_ARGS'])
  await click('지역')
  await click('서울')
  assert.equal(value(await look(), '지역'), '서울')
  await act({ kind: 'type', ref: await ref('날짜'), text: '2027-01-02' })
  assert.equal(value(await look(), '날짜'), '2027-01-02')
  await click('동의')
  assert.equal(value(await look(), '동의'), 'on')
  await act({ kind: 'drag', from: { ref: await ref('짐') }, to: { ref: await ref('칸') } })
  assert.ok(shows(await look(), '옮김'))
  await act({ kind: 'double_click', at: { ref: await ref('두 번') } })
  assert.ok(shows(await look(), '두 번'))
  const box = node(await look(), '담기').bounds!
  const { bounds } = await window()
  const windowPoint = { x: box.x - bounds.x + box.width / 2, y: box.y - bounds.y + box.height / 2 }
  await act({ kind: 'click', at: { windowPoint } })
  assert.ok(shows(await look(), '개수 2'))
  await act({ kind: 'scroll', ref: await ref('담기'), direction: 'down', amount: 10 })
  await new Promise((r) => setTimeout(r, 300))
  assert.ok(!shows(await look(), 'scrolled 0%'))
  assert.equal(await driver.releaseAll(), 'released')
})

test('T18 가려졌거나 쓸 수 없거나 사라진 요소는 보내지 않는다', needs, async (t) => {
  const { look, act, ref, click } = await open(t)
  const covered = await click('가림')
  assert.deepEqual([covered.delivery, covered.errorCode], ['not_sent', 'TARGET_NOT_READY'])
  assert.equal((await click('품절')).delivery, 'not_sent')
  const old = await ref('이름')
  await click('다음')
  assert.ok(shows(await look(), '다음 화면'))
  const stale = await act({ kind: 'click', at: { ref: old } })
  assert.deepEqual([stale.delivery, stale.errorCode], ['not_sent', 'STALE_OBSERVATION'])
})

test('T21 페이지의 확인 창은 요소로 보이고, 답하기 전에는 다른 조작을 보내지 않는다', needs, async (t) => {
  const { look, act, ref, click, driver, window } = await open(t)
  const name = await ref('이름')
  assert.equal((await click('주문 취소')).delivery, 'unverified')
  const asked = await look()
  assert.deepEqual(
    asked.nodes.map((n) => n.name),
    ['OK: 주문을 삭제할까요?', 'Cancel'],
  )
  assert.equal((await act({ kind: 'click', at: { ref: name } })).delivery, 'not_sent')
  await assert.rejects(driver.capture((await window()).id, options), /CAPTURE_FAILED/)
  await click('Cancel')
  assert.ok(shows(await look(), 'false'))
  await click('별명')
  await act({ kind: 'type', ref: await ref('별명은?'), text: '돌이' })
  await click('OK: 별명은?')
  assert.ok(shows(await look(), '곰돌이'))
})

test('T21 올릴 파일은 사용자가 고른 것만 쓴다', needs, async (t) => {
  const dir = folder(t)
  writeFileSync(join(dir, '영수증.txt'), 'x')
  const answers = [undefined, join(dir, '영수증.txt')]
  const { look, click } = await open(t, '/', { chooseFile: async () => answers.shift() })
  await click('첨부')
  assert.ok(!shows(await look(), '영수증'))
  await click('첨부')
  assert.ok(shows(await look(), '영수증.txt'))
})

test('T21 새로 열린 탭을 먼저 보고, 닫히면 이전 탭으로 돌아간다', needs, async (t) => {
  const { click, driver, window, act } = await open(t)
  const first = await window()
  await click('새 창')
  const all = await driver.listWindows('shop', options)
  assert.deepEqual(
    all.map((w) => [w.title, w.active]),
    [
      ['상점', false],
      ['다음', true],
    ],
  )
  await driver.act(first.id, { kind: 'focus_window' }, acting)
  assert.equal((await window()).id, first.id)
  assert.equal((await act({ kind: 'key', keys: 'tab' })).delivery, 'unverified')
})

test('T25 새로 열면 앞 탭을 닫고 앞 케이스의 오류를 버린다', needs, async (t) => {
  const { click, driver, look } = await open(t)
  await click('새 창')
  driver.takeWebErrors()
  await driver.prepare('shop', { ...options, fresh: true })
  const all = await driver.listWindows('shop', options)
  assert.deepEqual(
    all.map((w) => [w.title, w.active]),
    [['상점', true]],
  )
  assert.ok((await look()).nodes.length > 0)
})

test('느린 응답이 끝난 뒤에 결과를 돌려준다', needs, async (t) => {
  const { click, look } = await open(t, '/slow')
  await click('저장')
  assert.ok(shows(await look(), '저장했습니다'))
})

test('T19 허용하지 않은 주소는 읽지 않고, 사용자가 허용하면 읽는다', needs, async (t) => {
  const asked: string[] = []
  const answers = [false, true]
  const ask = { askOrigin: async (origin: string) => (asked.push(origin), answers.shift()) }
  for (const allowed of [false, true]) {
    const { driver, site, window } = await open(t, '/frames', ask)
    // 시작 주소는 허용되지만 다른 주소로 이동하면 묻는다
    const { id } = await window()
    const tab = (await driver.getTree(id, options)).texts ?? []
    assert.ok(
      tab.some((text) => text.includes('another site')),
      JSON.stringify(tab),
    )
    assert.ok(!tab.some((text) => text.includes('다음 화면')))
    await visit(driver, `${site.other}/next`)
    if (allowed) assert.equal((await window()).title, '다음')
    else {
      await assert.rejects(window(), (error) => error instanceof CuError && error.code === 'POLICY_DENIED')
      await assert.rejects(driver.getTree(id, options))
      // 거부한 주소는 다시 묻지 않고, 다시 열면 시작 주소로 돌아온다
      await assert.rejects(window())
      assert.equal(asked.length, 1)
      assert.equal((await driver.openApp('shop', acting)).delivery, 'unverified')
      assert.equal((await window()).title, '프레임')
    }
  }
})

test('같은 사이트의 프레임 안을 읽고 누른다', needs, async (t) => {
  const { click, look } = await open(t, '/frames')
  assert.ok(node(await look(), '안쪽').bounds)
  assert.equal((await click('안쪽')).delivery, 'unverified')
})

test('T20 오류를 종류별로 하나씩 세고 쿼리 값과 비밀값을 남기지 않는다', needs, async (t) => {
  const { driver, site } = await open(t, '/errors')
  await new Promise((r) => setTimeout(r, 1000))
  const { errors } = driver.takeWebErrors()
  const list = errors.map((e) => `${e.kind} ${e.message} ${e.count}`).sort()
  assert.doesNotMatch(JSON.stringify(errors), /SECRET/)
  const has = (pattern: RegExp) =>
    assert.equal(list.filter((e) => pattern.test(e)).length, 1, `${pattern}\n${list.join('\n')}`)
  has(/^javascript Error: 터짐 password=\[hidden\].* 1$/)
  has(/^javascript Error: 거부됨.* 1$/)
  has(/^javascript console: 콘솔 오류 1$/)
  has(/^http HTTP 404 GET 1$/)
  has(/^http HTTP 500 GET 1$/)
  has(/^cors MissingAllowOriginHeader GET 1$/)
  has(/^cors PreflightMissingAllowOriginHeader PUT 1$/)
  has(/^network net::ERR_(CONNECTION_REFUSED|UNSAFE_PORT) GET 1$/)
  has(/^blocked csp GET 1$/)
  has(/^cancelled net::ERR_ABORTED GET 1$/)
  assert.equal(list.length, 10, list.join('\n'))
  assert.equal(errors.find((e) => e.message.includes('404'))?.url, `${site.url}/missing?key=&page=`)
  assert.deepEqual(driver.takeWebErrors().errors, [])
})

test('열리지 않는 주소도 시작하고 이유를 오류로 알린다', needs, async (t) => {
  const { driver, look } = await open(t, '/', { targets: [{ id: 'shop', kind: 'web', url: 'http://127.0.0.1:9/' }] })
  await look()
  assert.ok(driver.takeWebErrors().errors.some((e) => e.kind === 'network'))
})

test('사용자가 브라우저를 닫으면 창이 없고, 다시 열 수 있다. 끝나면 켠 브라우저가 남지 않는다', needs, async (t) => {
  const { driver, window, dir } = await open(t)
  process.kill(driver.pid)
  for (let i = 0; i < 50 && (await driver.listWindows('shop', options).catch(() => [0])).length; i++)
    await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(await driver.listWindows('shop', options), [])
  assert.equal((await driver.openApp('shop', acting)).delivery, 'unverified')
  assert.equal((await window()).title, '상점')
  const { pid } = driver
  await driver.close()
  assert.throws(() => process.kill(pid, 0), /ESRCH/)
  assert.ok(existsSync(join(dir, 'browser')))
  // 연결이 끊겼던 구간을 알린다
  assert.equal(driver.takeWebErrors().gaps.length > 0, true)
})

function lockExists(profile: string): boolean {
  try {
    readFileSync(join(profile, 'Local State'))
    return true
  } catch {
    return false
  }
}

/** 페이지가 스스로 이동한 것처럼 한다 */
async function visit(driver: BrowserDriver, url: string): Promise<void> {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.connectOverCDP(driver.endpoint!)
  const page = browser
    .contexts()[0]!
    .pages()
    .find((p) => p.url().startsWith('http'))!
  await page.evaluate((to) => void (location.href = to), url)
  await page.waitForURL(url)
  await browser.close()
}
export type { Site }

test(
  'T18 제한 시간 안에 준비되지 않은 브라우저는 종료 요청을 무시해도 남지 않는다',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'omni-slow-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const executable = join(dir, 'slow.sh')
    const pidFile = join(dir, 'pid')
    const script = `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 0.1; done\n`
    writeFileSync(executable, script, { mode: 0o755 })
    await assert.rejects(launchBrowser({ executable, profile: join(dir, 'p'), deadlineMs: 500 }), /제한 시간/)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    assert.ok(pid > 0)
    assert.throws(() => process.kill(pid, 0), /ESRCH/)
  },
)
