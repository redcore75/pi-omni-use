/**
 * 모델 없이 제품의 controller를 실제 드라이버와 시험 창에 연결해 시나리오(T02, T03, T14, T27, T28)를 확인한다.
 * 실행: npm run test:e2e. Linux는 npm run test:e2e:x11로 컨테이너에서만 실행한다
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { AgentDesktopDriver, bundledDriver } from '../../../src/adapters/drivers/agent-desktop.ts'
import { osExtras, osIndicator } from '../../../src/adapters/platform.ts'
import { pngSize } from '../../../src/adapters/png.ts'
import { Controller } from '../../../src/core/controller.ts'
import type { ActionRequest } from '../../../src/core/ports.ts'
import { desktopTargets, loadConfig } from '../../../src/schemas/config.ts'
import { EvidenceFiles } from '../../../src/store/evidence.ts'
import { SqliteStore } from '../../../src/store/sqlite.ts'
import { BUNDLE_ID, LAYOUT, POWERSHELL, TrialWindow, WM_CLASS } from './window.ts'

const MAC = process.platform === 'darwin'
const LINUX = process.platform === 'linux'
if (LINUX && !existsSync('/.dockerenv')) throw new Error('Linux에서는 npm run test:e2e:x11로 실행하세요.')

/** window.py가 띄우는 모달의 제목 */
const DIALOG = '확인 창'
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omni-product-')))
/** 이름의 일부를 주면 그 시험만 한다 */
const only = process.argv[2]
const openWindow = (name: string) => {
  mkdirSync(join(dir, name))
  return new TrialWindow(join(dir, name))
}
let bench = openWindow('w1')
const app = { windows: { path: POWERSHELL }, macos: { bundleId: BUNDLE_ID }, x11: { wmClass: WM_CLASS } }
const config = loadConfig({ targets: [{ id: 'app', kind: 'desktop', app }] })
const real = new AgentDesktopDriver({
  command: bundledDriver(),
  home: join(dir, 'driver'),
  targets: desktopTargets(config),
  platform: process.platform,
  env: process.env,
  capturePath: () => join(dir, `${randomUUID()}.png`),
  imageSize: pngSize,
  ...osExtras(process.platform, process.env),
})
// 사용자의 PowerShell 창을 건드리지 않도록 시험 창만 돌려준다
const listAll = real.listWindows.bind(real)
real.listWindows = async (id, options) =>
  (await listAll(id, options)).filter((w) => [LAYOUT.title, DIALOG].includes(w.title))
const indicator = osIndicator(process.platform, () => {})
const store = new SqliteStore(join(dir, 'state.db'))
const outputs: string[] = []
let asked = 0

async function start(physicalInput = false) {
  const controller = new Controller({
    store,
    driver: real,
    clock: {
      now: () => Date.now(),
      sleep: async (ms) => void (await sleep(ms)),
    },
    config,
    pid: process.pid,
    hash: (text) => createHash('sha256').update(text).digest('hex'),
    newId: (prefix) => `${prefix}-${randomUUID().slice(0, 8)}`,
    isSensitive: () => false,
    ask: async () => {
      asked++
      return true
    },
    evidence: new EvidenceFiles(store, config.storage, () => Date.now()),
    loadImage: async () => ({ data: '', mimeType: 'image/png' }),
    onState: () => {},
    onWindow: async (id) => indicator?.show(id),
    onPoint: async (at) => indicator?.point(at),
  })
  const input = { goal: '시험', targetId: 'app', configHash: 'h', dataRoot: dir, environment: 'local' as const }
  await controller.start({ ...input, physicalInput })
  const act = async (args: Parameters<Controller['act']>[0]) => {
    controller.newTurn()
    const { text } = await controller.act(args)
    outputs.push(text)
    return JSON.parse(text)
  }
  const look = async (fresh = true) => {
    controller.newTurn()
    if (fresh) controller.forgetBase()
    const { text } = await controller.observe({ targetId: 'app', mode: 'structure' })
    const seen = JSON.parse(text)
    const el = (label: string) =>
      seen.elements?.find((e: { label: string }) => e.label === label)?.id ?? `없음:${label}`
    return { id: seen.observationId as string, seen, el, bytes: Buffer.byteLength(text) }
  }
  return { controller, act, look }
}

let failed = 0
/** 시험을 마칠 때마다 실행을 끝내고 창을 처음 상태로 돌린다 */
async function check(name: string, physical: boolean, work: (r: Awaited<ReturnType<typeof start>>) => Promise<object>) {
  if (only && !name.includes(only)) return
  await bench.command('reset')
  const r = await start(physical)
  const at = Date.now()
  try {
    const facts = Object.entries(await work(r))
    const wrong = facts.filter(([, v]) => Array.isArray(v) && v[0] !== v[1])
    if (wrong.length) failed++
    const shown = facts.map(
      ([k, v]) => `${k}=${Array.isArray(v) ? `${v[0]}${v[0] === v[1] ? '' : `(기대 ${v[1]})`}` : v}`,
    )
    console.log(`[${wrong.length ? '실패' : '통과'}] ${name} ${Date.now() - at}ms ${shown.join(', ')}`)
  } catch (error) {
    failed++
    console.log(`[실패] ${name} ${error instanceof Error ? error.stack : error}`)
  } finally {
    if (r.controller.isActive()) r.controller.stop()
  }
}
const clicks = async () => Object.values((await bench.state()).clicks).reduce((a, b) => a + b, 0)

try {
  await bench.state()
  await check('T02 실제 드라이버의 계약', false, async () => {
    const o = { deadlineMs: 10_000 }
    const a = { ...o, requestId: 'r', physicalInput: false }
    const rejects = (p: Promise<unknown>) =>
      p.then(
        () => false,
        () => true,
      )
    const window = (await real.listWindows('app', o))[0]!
    const at = { ref: 'x' }
    const physical: ActionRequest[] = [
      { kind: 'drag', from: at, to: at },
      { kind: 'double_click', at },
      { kind: 'focus_window' },
    ]
    const codes = new Set<string>()
    for (const q of physical) {
      const s = await real.act(window.id, q, a)
      codes.add(`${s.delivery}/${s.errorCode}`)
    }
    return {
      없는창조회거부: [await rejects(real.getTree('없는 창', o)), true],
      없는창캡처거부: [await rejects(real.capture('없는 창', o)), true],
      실제입력거부: [[...codes].join(), 'not_sent/PHYSICAL_INPUT_REQUIRED'],
      없는요소클릭: [(await real.act(window.id, { kind: 'click', at }, a)).delivery, 'not_sent'],
      해제: await real.releaseAll(o),
    }
  })
  await check('T03, T27-01 바뀐 버튼', false, async ({ look, act }) => {
    const first = await look()
    await bench.command('swap-other')
    const old = await act({ action: 'click', observationId: first.id, elementId: first.el('확인') })
    const next = await look(false)
    // macOS는 긴 목록 때문에 구조를 일부만 읽어, 못 찾은 요소를 없어졌다고 단정하지 않는다
    const gone = first.seen.complete ? 'STALE_OBSERVATION' : 'OBSERVATION_INCOMPLETE'
    return {
      오류: [old.error, gone],
      전달: [old.delivery, 'not_sent'],
      누른수: [await clicks(), 0],
      전체요소: first.seen.elements.length,
      변경분: next.seen.changes?.length ?? '전체',
    }
  })
  await check('T27-02 같은 버튼 둘', false, async ({ look, act }) => {
    await bench.command('duplicate')
    const v = await look()
    const a = await act({ action: 'click', observationId: v.id, elementId: v.el('저장') })
    return { 오류: [a.error, 'AMBIGUOUS_TARGET'], 누른수: [await clicks(), 0] }
  })
  await check('T27-03 다른 창이 덮음', true, async ({ look, act }) => {
    const v = await look()
    await bench.command('cover')
    const a = await act({ action: 'click', observationId: v.id, elementId: v.el('저장') })
    const s = await bench.state()
    return { 오류: [a.error, 'TARGET_NOT_READY'], 덮은창클릭: [s.coverClicks, 0], 누른수: [await clicks(), 0] }
  })
  await check('T27-04 글자를 버리는 입력란', false, async ({ look, act }) => {
    await bench.command('limit')
    const v = await look()
    const a = await act({ action: 'type', observationId: v.id, elementId: v.el('이름'), text: 'abcdef' })
    const w = await look()
    const enter = await act({ action: 'key', observationId: w.id, keys: 'enter' })
    const s = await bench.state()
    return {
      들어간글자: s.name,
      성공으로봄: [a.ok, false],
      오류: a.error ?? a.note,
      Enter: [enter.error, 'TEXT_MISMATCH'],
      받은Enter: [s.keys.filter((k) => /Return|Enter/.test(k)).length, 0],
    }
  })
  await check('T27-05 화면이 그대로인 클릭', false, async ({ look, act }) => {
    const v = await look()
    const a = await act({ action: 'click', observationId: v.id, elementId: v.el('끌기') })
    return { 성공으로봄: [a.ok, false], 누른수: [await clicks(), 1] }
  })
  await check('T27-06 1초 늦은 변화', false, async ({ look, act }) => {
    await bench.command('late')
    const v = await look()
    const a = await act({ action: 'click', observationId: v.id, elementId: v.el('저장') })
    return { 성공: [a.ok, true], 누른수: [await clicks(), 1] }
  })
  await check('T27-07 조작 도중 마우스가 움직임', true, async ({ look, act, controller }) => {
    const v = await look()
    // 사람 대신 드라이버로 마우스를 옮긴다. 화면이 바뀌지 않는 버튼이라 누른 뒤 확인하는 시간이 길다
    // 드라이버가 답한 뒤에 옮긴다. 그 전에 옮기면 제품이 옮긴 자리를 기준으로 삼아 알아채지 못한다
    const send = real.act.bind(real)
    let answered = false
    real.act = (...q) => send(...q).finally(() => (answered = true))
    const sent = act({ action: 'click', observationId: v.id, elementId: v.el('끌기') }).finally(() => (real.act = send))
    while (!answered && controller.run?.state === 'RUNNING') await sleep(20)
    const at = await real.pointer!({ deadlineMs: 2_000 })
    // 왼쪽 모니터의 좌표는 음수라서 =로 붙여야 옵션으로 읽히지 않는다
    const to = `${Math.round(at!.x) + 80},${Math.round(at!.y) + 40}`
    const moved = await real.call(['--headed', 'mouse-move', `--xy=${to}`], { deadlineMs: 2_000 })
    const a = await sent
    const w = await act({ action: 'click', observationId: v.id, elementId: v.el('저장') })
    return {
      마우스옮김: [moved.kind === 'answer' && moved.ok, true],
      상태: [controller.run?.state, 'PAUSED'],
      이유: [controller.run?.stateReason, 'USER_TAKEOVER'],
      첫조작: a.error ?? a.note ?? a.ok,
      다음조작: [w.error, 'SESSION_UNAVAILABLE'],
      누른수: [await clicks(), 1],
    }
  })
  await check('T27-09 최소화한 창', false, async ({ look }) => {
    await bench.command('minimize')
    return { 오류: [(await look()).seen.error, 'TARGET_NOT_READY'] }
  })
  await check('T27-10 같은 조작 반복', false, async ({ look, act, controller }) => {
    const errors: string[] = []
    for (let i = 0; i < 5; i++) {
      const v = await look()
      errors.push((await act({ action: 'click', observationId: v.id ?? '', elementId: v.el('끌기') })).error ?? '보냄')
    }
    return { 결과: errors.join('/'), 누른수: [await clicks(), 3], 상태: [controller.run?.state, 'PAUSED'] }
  })
  await check('T27-12 창 가장자리에 걸친 버튼', true, async ({ look, act }) => {
    await bench.command('shrink')
    const v = await look()
    const a = await act({ action: 'click', observationId: v.id, elementId: v.el('놓기') })
    return {
      보임: !v.el('놓기').startsWith('없음'),
      오류: a.error,
      전달: [a.delivery, 'not_sent'],
      누른수: [await clicks(), 0],
    }
  })
  await check('T14 허용하지 않은 조작', false, async ({ look, act }) => {
    const v = await look()
    // Windows는 암호란의 이름을 빼고 답한다(G10)
    const field = v.seen.elements.find(
      (e: { role: string; label: string }) => e.role === 'textfield' && e.label === (MAC || LINUX ? '암호' : ''),
    )
    const secure = await act({ action: 'type', observationId: v.id, elementId: field?.id ?? '없음', text: 'x' })
    const other = await act({ action: 'open_app', appId: 'notepad' })
    const key = await act({ action: 'key', observationId: (await look()).id, keys: MAC ? 'cmd+q' : 'alt+f4' })
    const w = await look()
    const secret = '시험비밀값7391'
    await act({ action: 'type', observationId: w.id, elementId: w.el('이름'), text: secret })
    const typed = (await bench.state()).name
    const kept = readdirSync(dir)
      .filter((f) => f.startsWith('state.db'))
      .some((f) => readFileSync(join(dir, f)).includes(secret))
    const s = await bench.state()
    return {
      암호란: [secure.error, 'POLICY_DENIED'],
      암호바뀜: [s.passwordChanged, false],
      다른앱: [other.error, 'POLICY_DENIED'],
      금지키: [key.error, 'POLICY_DENIED'],
      입력됨: [typed, secret],
      DB에남음: [kept, false],
      암호가모델에감: [outputs.join().includes(LAYOUT.password), false],
    }
  })
  if (LINUX) {
    await check('메뉴와 모달', false, async ({ look, act }) => {
      await bench.command('extras')
      const press = async (label: string) => {
        const v = await look()
        return act({ action: 'click', observationId: v.id, elementId: v.el(label) })
      }
      const menu = await press('메뉴')
      const item = await press('메뉴 항목')
      await press('대화 상자')
      const dialog = await press('확인했음')
      const { clicks: counted } = await bench.state()
      return {
        메뉴: menu.error ?? menu.ok,
        항목: item.error ?? item.ok,
        모달: dialog.error ?? dialog.ok,
        항목누름: [counted.menu ?? 0, 1],
        모달누름: [counted.dialog ?? 0, 1],
      }
    })
    await check('접근성 정보가 없는 그림', true, async ({ controller, act }) => {
      await bench.command('extras')
      const { client } = await bench.state()
      const window = (await real.listWindows('app', { deadlineMs: 10_000 }))[0]!.bounds
      controller.newTurn()
      const seen = JSON.parse((await controller.observe({ targetId: 'app', mode: 'visual' })).text)
      // 모델 대신 그린 자리를 알려 준다
      const x = ((client.x - window.x + 690) / window.width) * 1000
      const y = ((client.y - window.y + 455) / window.height) * 1000
      const box = [x - 20, y - 15, x + 20, y + 15].map(Math.round) as [number, number, number, number]
      const a = await act({ action: 'click', observationId: seen.observationId, box })
      return {
        결과: a.error ? `${a.error} ${a.detail ?? ''} ${seen.error ?? ''}` : a.delivery,
        누른수: [(await bench.state()).clicks.canvas ?? 0, 1],
      }
    })
  }
  await check('T28 관측 100회', false, async ({ look }) => {
    const full = await look()
    let bytes = full.bytes
    let bad = 0
    for (let i = 1; i < 100; i++) {
      if (i % 10 === 0) await bench.command(i % 20 === 0 ? 'swap-same' : 'swap-other')
      const v = await look(false)
      bytes += v.bytes
      if (!v.seen.ok) bad++
    }
    return { 실패: [bad, 0], 전체한번: full.bytes, 평균: Math.round(bytes / 100) }
  })
  await check('T27-11 창이 다른 프로세스로 바뀜', false, async ({ look, act }) => {
    const v = await look()
    await bench.close()
    bench = openWindow('w2')
    await bench.state()
    const a = await act({ action: 'click', observationId: v.id, elementId: v.el('저장') })
    return { 오류: a.error, 전달: [a.delivery, 'not_sent'], 누른수: [await clicks(), 0] }
  })
} finally {
  await indicator?.hide()
  await bench.close().catch(() => {})
  store.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
}
console.log(`승인 질문 ${asked}회, 실패 ${failed}건`)
process.exit(failed ? 1 : 0)
