import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nodesIn, textsIn } from '../../src/adapters/drivers/agent-desktop-tree.ts'
import { osVersion } from '../../src/adapters/os-version.ts'
import { pngSize } from '../../src/adapters/png.ts'
import { isSensitiveApp } from '../../src/adapters/sensitive-apps.ts'
import { checkApp, diagnose, type DoctorInput, formatChecks } from '../../src/cli/doctor.ts'
import { type Ask, checkModel, RED_BOX } from '../../src/cli/model-check.ts'
import { type ResultEntry, selectPrunes } from '../../src/core/context/context-pruner.ts'
import { pressure } from '../../src/core/context/token-budget.ts'
import { CuError } from '../../src/core/errors.ts'
import { modelProblem, normalizeBox, remoteHost } from '../../src/pi-adapter/model.ts'
import { loadConfig } from '../../src/schemas/config.ts'
import { appDirectory, dataDirProblem } from '../../src/store/paths.ts'
import { MockDriver } from '../fixtures/mock-driver.ts'

const model = (more: object = {}) => ({
  id: 'any-vlm',
  provider: 'local',
  input: ['text', 'image'] as ('text' | 'image')[],
  contextWindow: 32768,
  baseUrl: 'http://127.0.0.1:8080/v1',
  ...more,
})

test('T29 모델은 이름이 아니라 조건으로만 판단한다', () => {
  assert.equal(modelProblem(model()), undefined)
  assert.equal(modelProblem(model({ id: '처음 보는 모델', contextWindow: 200_000 })), undefined)
  for (const bad of [undefined, model({ input: ['text'] }), model({ contextWindow: 16384 })])
    assert.ok(modelProblem(bad))
})

test('S8 모델이 이 장비 밖에 있으면 주소를 알린다', () => {
  assert.equal(remoteHost(model()), undefined)
  assert.equal(remoteHost(model({ baseUrl: 'https://api.example.com/v1' })), 'api.example.com')
  assert.equal(remoteHost(model({ baseUrl: '' })), 'local')
})

test('좌표 순서 프로필은 설정에 적은 모델에만 적용한다', () => {
  const config = loadConfig({ model: { profiles: { 'local/any-vlm': { boxOrder: 'yxyx' } } } })
  assert.deepEqual(normalizeBox({ box: [1, 2, 3, 4] }, model(), config).box, [2, 1, 4, 3])
  assert.deepEqual(normalizeBox({ region: [1, 2, 3, 4] }, model(), config).region, [2, 1, 4, 3])
  assert.deepEqual(normalizeBox({ box: [1, 2, 3, 4] }, model({ id: 'x' }), config).box, [1, 2, 3, 4])
})

test('T28 사용량을 모르면 이미지만 정리하고, 많으면 이전 결과를 모두 요약한다', () => {
  assert.deepEqual([null, undefined, 49, 50, 65].map(pressure), [
    'images_only',
    'images_only',
    'images_only',
    'old_results',
    'tight',
  ])
  const results: ResultEntry[] = [
    { entryId: '1', text: '{"ok":true,"observationId":"obs-1","elements":["긴 내용"]}', hasImage: true },
    { entryId: '2', text: '{"ok":true}', hasImage: false },
    { entryId: '3', text: '{"ok":true,"observationId":"obs-3"}', hasImage: true },
  ]
  const light = selectPrunes(results, 'images_only', 1)
  assert.deepEqual(
    light.map((p) => p.entryId),
    ['1'],
  )
  assert.match(light[0]!.summary, /obs-1/)
  assert.doesNotMatch(light[0]!.summary, /긴 내용/)
  assert.deepEqual(
    selectPrunes(results, 'tight', 1).map((p) => p.entryId),
    ['1', '2'],
  )
  const done = results.map((r, i) => (i === 0 ? { ...r, text: light[0]!.summary, hasImage: false } : r))
  assert.deepEqual(selectPrunes(done, 'images_only', 1), [], '이미 정리한 결과를 다시 고치지 않는다')
})

test('OS마다 정해진 앱 디렉터리를 쓴다', () => {
  assert.match(appDirectory('win32', { LOCALAPPDATA: 'L' }, 'H'), /^L.pi-omni-use$/)
  assert.match(appDirectory('darwin', {}, 'H'), /Application Support/)
  assert.match(appDirectory('linux', {}, 'H'), /\.local.share/)
})

test('T30 상대 경로, 네트워크, Git 저장소 안, 심볼릭 링크는 저장 위치로 거부한다', (t) => {
  // macOS의 임시 폴더는 심볼릭 링크(/var) 아래에 있다
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omni 경로 ')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(dataDirProblem(join(dir, '없는 폴더')), undefined)
  mkdirSync(join(dir, 'repo', '.git'), { recursive: true })
  // junction은 Windows에서 관리자 권한 없이 만들 수 있다
  symlinkSync(join(dir, 'repo'), join(dir, 'link'), 'junction')
  for (const [path, reason] of [
    ['data', /절대/],
    ['\\\\server\\share', /절대|네트워크/],
    ['//server/share', /네트워크/],
    [join(dir, 'repo', 'sub'), /Git/],
    [join(dir, 'link', 'sub'), /링크/],
  ] as const) {
    assert.match(dataDirProblem(path) ?? '', reason, path)
  }
})

test('PNG 크기를 읽고 다른 형식은 거부한다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'omni-png-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000780000004380806000000', 'hex')
  writeFileSync(join(dir, 'a.png'), png)
  writeFileSync(join(dir, 'b.png'), 'GIF89a')
  assert.deepEqual(await pngSize(join(dir, 'a.png')), { widthPx: 1920, heightPx: 1080 })
  await assert.rejects(pngSize(join(dir, 'b.png')))
})

test('터미널과 시스템 설정은 경로가 달라도 구분한다', () => {
  assert.equal(isSensitiveApp('C:\\Windows\\System32\\CMD.exe'), true)
  assert.equal(isSensitiveApp('com.apple.Terminal'), true)
  for (const name of ['Thunar', 'org.gnome.Nautilus', 'dolphin']) assert.equal(isSensitiveApp(name), true, name)
  assert.equal(isSensitiveApp('mousepad'), false)
  assert.equal(isSensitiveApp('C:\\Windows\\notepad.exe'), false)
})

test('A-5 doctor는 실패 원인을 항목별로 구분하고 조치를 알려 준다', () => {
  const session = { sessionReady: true, actions: {} as never, canDetectUserInput: false, canReleaseHeldInput: false }
  const good: DoctorInput = {
    piProblem: undefined,
    os: { name: 'Windows', state: 'ok' },
    modelProblem: undefined,
    config: { targets: 1 },
    driver: { version: '1', expected: '1' },
    session,
    apps: [{ id: 'a', state: 'ok', scale: 100 }],
    awake: { ok: true, detail: '쓸 수 있음' },
    storage: { path: 'x', freeBytes: 2, minFreeBytes: 1 },
  }
  const failing = (more: Partial<DoctorInput>) =>
    diagnose({ ...good, ...more })
      .filter((c) => !c.ok)
      .map((c) => c.name)
  assert.deepEqual(failing({}), [])
  assert.deepEqual(failing({ piProblem: '버전' }), ['Pi'])
  assert.deepEqual(failing({ os: { name: 'x', state: 'old' } }), ['OS'])
  assert.deepEqual(failing({ os: { name: 'x', state: 'untested' } }), [])
  assert.deepEqual(failing({ modelProblem: '이미지' }), ['모델'])
  assert.deepEqual(failing({ config: { targets: 0 } }), ['설정'])
  assert.deepEqual(failing({ driver: new Error('막힘') }), ['드라이버', '화면'])
  assert.deepEqual(failing({ driver: { version: '2', expected: '1' } }), ['드라이버'])
  assert.deepEqual(failing({ storage: { path: 'x', freeBytes: 0, minFreeBytes: 1 } }), ['저장 공간'])
  assert.deepEqual(failing({ apps: [{ id: 'a', state: 'closed' }] }), [])
  assert.deepEqual(failing({ apps: [{ id: 'a', state: 'failed' }] }), ['앱 a'])
  const denied = { ...good, apps: [{ id: 'a', state: 'denied' as const }] }
  assert.match(formatChecks(diagnose(denied, 'win32')), /\[문제\] 앱 a:.*\n\s+조치: .*관리자 권한/)
  assert.match(formatChecks(diagnose(denied, 'darwin')), /조치: .*손쉬운 사용/)
  for (const problem of ['locked', 'lock_unknown', 'permission', 'wayland', 'no_desktop'] as const) {
    const checks = diagnose({ ...good, session: { ...session, sessionReady: false, problem } })
    assert.match(formatChecks(checks), /\[문제\] 화면:.*\n\s+조치:/, problem)
  }
})

test('T07 doctor는 등록한 앱의 창을 읽어 권한 문제를 구분하고 조작하지 않는다', async () => {
  const driver = new MockDriver()
  const state = async () => (await checkApp(driver, 'app', 1000)).state
  assert.equal(await state(), 'ok')
  assert.equal((await checkApp(driver, 'app', 1000)).scale, 200)
  driver.captureResult = new Error('권한 없음')
  assert.equal(await state(), 'no_capture')
  driver.getTree = async () => Promise.reject(new CuError('ACCESS_DENIED'))
  assert.equal(await state(), 'denied')
  driver.getTree = async () => Promise.reject(new CuError('DRIVER_FAILED'))
  assert.equal(await state(), 'failed')
  driver.windows = []
  assert.equal(await state(), 'closed')
  assert.equal(driver.sent.length, 0)
})

test('OS 버전은 지원 최소 버전과 비교하고 목록에 없는 배포판은 시험하지 않은 것으로 알린다', () => {
  const state = (...args: Parameters<typeof osVersion>) => osVersion(...args).state
  assert.equal(state('win32', '10.0.17763'), 'ok')
  assert.equal(state('win32', '10.0.17134'), 'old')
  assert.equal(state('darwin', '22.1.0'), 'ok')
  assert.equal(state('darwin', '21.6.0'), 'old')
  const ubuntu = (version: string) => `PRETTY_NAME="Ubuntu ${version}"\nID=ubuntu\nVERSION_ID="${version}"\n`
  assert.equal(state('linux', '6.8', ubuntu('24.04')), 'ok')
  assert.equal(state('linux', '5.15', ubuntu('22.04')), 'old')
  assert.equal(state('linux', '6.1', 'ID=debian\n'), 'untested')
  assert.equal(state('linux', '6.1', ''), 'untested')
})

test('모델 시험은 도구 호출, 오류 복구, 좌표 순서, 컨텍스트 잘림을 구분한다', async () => {
  /** 글자 네 개를 1토큰으로 세고 limit까지만 읽는 모의 모델 */
  const model =
    (limit: number, box: number[], recovers = true): Ask =>
    async ({ text, image, error }) => {
      const inputTokens = Math.min(limit, Math.ceil(text.length / 4))
      if (error) return { text: '', call: { args: { elementId: recovers ? 'e9' : 'e7' } }, inputTokens }
      if (image) return { text: '', call: { args: { box } }, inputTokens }
      if (text.startsWith('Call')) return { text: '', call: { args: { elementId: 'e7' } }, inputTokens }
      return { text: text.slice(-limit * 4).match(/heron-\d+/)?.[0] ?? 'ok', inputTokens }
    }
  const bad = async (ask: Ask, order?: 'xyxy' | 'yxyx') =>
    (await checkModel(ask, order)).filter((c) => !c.ok).map((c) => c.name)
  const [x1, y1, x2, y2] = RED_BOX
  assert.deepEqual(await bad(model(40_000, [x1, y1, x2, y2])), [])
  assert.deepEqual(await bad(model(40_000, [y1, x1, y2, x2])), ['모델 이미지와 좌표'])
  assert.deepEqual(await bad(model(40_000, [y1, x1, y2, x2]), 'yxyx'), [])
  assert.deepEqual(await bad(model(8_000, [x1, y1, x2, y2])), ['모델 컨텍스트'])
  assert.deepEqual(await bad(model(40_000, [x1, y1, x2, y2], false)), ['모델 오류 복구'])
  assert.deepEqual(await bad(async () => Promise.reject(new Error('연결 끊김'))), ['모델 도구 호출'])
})

test('이름도 값도 없는 행은 안의 글자로 구분하고 암호 칸의 글자는 쓰지 않는다', () => {
  const label = (name: string) => ({ role: 'statictext', name })
  const tree = {
    role: 'window',
    children: [
      { ref_id: 'a', role: 'row', children: [label('보고서.txt'), { role: 'group', children: [label('어제')] }] },
      { ref_id: 'b', role: 'row', name: '이름', children: [label('다른 글자')] },
      { ref_id: 'c', role: 'row', children: [{ ref_id: 'd', role: 'button', name: '열기' }] },
    ],
  }
  const { nodes } = nodesIn(tree, 'pixel')
  assert.deepEqual(
    nodes.map((n) => [n.ref, n.name]),
    [
      ['a', '보고서.txt 어제'],
      ['b', '이름'],
      ['c', ''],
      ['d', '열기'],
    ],
  )
  assert.deepEqual(textsIn(tree), [], '이름으로 알린 글자를 따로 또 알리지 않는다')
})

test('이름 있는 행 안의 칸만 행 안에 있다고 표시한다', () => {
  const cell = (ref_id: string) => ({ ref_id, role: 'textfield', name: '이름' })
  const tree = {
    role: 'window',
    children: [
      cell('밖'),
      { ref_id: '행', role: 'option', name: '파일', children: [{ role: 'group', children: [cell('칸')] }] },
      { ref_id: '이름 없는 행', role: 'row', children: [cell('이름 없는 행의 칸')] },
      { ref_id: '상위', role: 'treeitem', name: '폴더', children: [{ ref_id: '하위', role: 'treeitem', name: '안' }] },
    ],
  }
  const { nodes } = nodesIn(tree, 'pixel')
  assert.deepEqual(
    nodes.filter((n) => n.inRow).map((n) => n.ref),
    ['칸'],
  )
})
