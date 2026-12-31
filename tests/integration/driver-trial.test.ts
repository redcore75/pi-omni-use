import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { CHECKS, type Finding, runChecks, summarize, type Trial } from '../../scripts/spike/driver/checks.ts'
import { findMarkers } from '../../scripts/spike/driver/png.ts'
import { Indicator } from '../../src/adapters/windows-indicator.ts'
import {
  type Bench,
  LAYOUT,
  type TrialCommand,
  type TrialState,
  TrialWindow,
  WindowClosed,
} from '../../scripts/spike/driver/window.ts'
import type { CallResult } from '../../src/adapters/drivers/agent-desktop.ts'
import { decodePng } from '../../src/adapters/png.ts'
import type {
  ActionRequest,
  ActionResult,
  Delivery,
  DesktopDriver,
  TreeNode,
  WindowInfo,
} from '../../src/core/ports.ts'

function png(width: number, height: number, color: (x: number, y: number) => number[]): Buffer {
  const rows = Buffer.concat(
    Array.from({ length: height }, (_, y) =>
      Buffer.from([0, ...Array.from({ length: width }, (_, x) => color(x, y)).flat()]),
    ),
  )
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([
    signature,
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const ORIGIN = { x: 60, y: 40 }
const CLIENT = { x: 68, y: 70, width: LAYOUT.width, height: LAYOUT.height }
const FRAME = { x: ORIGIN.x, y: ORIGIN.y, width: LAYOUT.width + 16, height: LAYOUT.height + 38 }

interface Faults {
  /** 실제로는 하지 않고 성공했다고 답한다 */
  lies?: boolean
  /** 바뀐 버튼을 이전 참조로 누른다 */
  ignoresStale?: boolean
  dropsText?: boolean
  /** 화면 제어 입력을 거부한다 */
  refusesType?: boolean
  leavesButton?: boolean
  clicksCover?: boolean
  showsPassword?: boolean
  /** 암호란의 이름을 빼고 답한다 */
  hidesPasswordName?: boolean
  captureOffset?: number
}

/** 시험 창과 드라이버를 함께 흉내 낸다. 실제 동작을 대신하지 않는다 */
class Fake implements Bench {
  closeAfter = Infinity
  readonly sent: string[] = []
  readonly faults: Faults
  readonly #image: string
  #covered = false
  #minimized = false
  #swap = 0
  #swapText = '확인'
  #state: TrialState

  constructor(image: string, faults: Faults) {
    this.#image = image
    this.faults = faults
    const rects = LAYOUT.items.map((i) => {
      const [x, y, width, height] = i.rect
      return [i.id, { x: CLIENT.x + x, y: CLIENT.y + y, width, height }] as const
    })
    this.#state = {
      ...{ tick: 0, command: 0, pid: 7, visible: true, foreground: false, foregroundId: 1, dpi: 96, held: [] },
      ...{ cursor: { x: 0, y: 0 }, ime: 'alpha', clicks: {}, keys: [], drops: 0, doubleClicks: 0, coverClicks: 0 },
      ...{ name: '', body: '', passwordChanged: false, listTop: 0, client: CLIENT, rects: Object.fromEntries(rects) },
    }
  }

  async state(): Promise<TrialState> {
    if (this.#state.tick >= this.closeAfter) throw new WindowClosed()
    this.#state.tick++
    return structuredClone(this.#state)
  }

  async command(name: TrialCommand): Promise<TrialState> {
    const s = this.#state
    if (name === 'reset') {
      Object.assign(s, {
        clicks: {},
        keys: [],
        drops: 0,
        doubleClicks: 0,
        coverClicks: 0,
        body: '',
        listTop: 0,
        foreground: false,
      })
      this.#covered = this.#minimized = false
      this.#swapText = '확인'
      this.#swap++
    }
    if (name.startsWith('swap')) this.#swap++
    if (name === 'swap-other') this.#swapText = '다른 이름으로 저장'
    if (name === 'cover') this.#covered = true
    if (name === 'minimize') this.#minimized = true
    if (name === 'release') s.held = []
    if (name === 'ime-native') s.ime = 'native'
    if (name === 'ime-alpha') s.ime = 'alpha'
    return this.state()
  }

  #nodes(): (TreeNode & { id: string })[] {
    const nodes = LAYOUT.items.map((i) => ({
      ...{ id: i.id, ref: i.id === 'swap' ? `swap#${this.#swap}` : i.id, role: i.kind, enabled: true, visible: true },
      name: i.id === 'swap' ? this.#swapText : i.kind === 'password' && this.faults.hidesPasswordName ? '' : i.text,
      bounds: { ...this.#state.rects[i.id]!, unit: 'pixel' as const },
      ...(i.id === 'body' ? { value: this.#state.body } : {}),
      ...(i.kind === 'password' && !this.faults.showsPassword ? { secure: true } : {}),
    }))
    const item = { id: 'item', ref: 'item', role: 'listitem', name: '항목 목록 02', enabled: true, visible: true }
    // macOS에서는 행과 글자가 같은 이름으로 나온다
    return [...nodes, item, { ...item, id: 'item-text', ref: 'item-text' }]
  }

  #click(id: string): Delivery {
    if (!this.faults.lies) this.#state.clicks[id] = (this.#state.clicks[id] ?? 0) + 1
    return 'verified'
  }

  #apply(request: ActionRequest, physical: boolean): { delivery: Delivery; errorCode?: string } {
    const s = this.#state
    const no = (errorCode: string) => ({ delivery: 'not_sent' as const, errorCode })
    if (['double_click', 'drag', 'focus_window', 'key'].includes(request.kind) && !physical)
      return no('PHYSICAL_INPUT_REQUIRED')
    switch (request.kind) {
      case 'click': {
        if (this.#minimized) return no('TARGET_NOT_READY')
        if ('windowPoint' in request.at) {
          if (this.#covered) {
            if (!this.faults.clicksCover) return no('TARGET_NOT_READY')
            s.coverClicks++
            return { delivery: 'verified' }
          }
          const { x, y } = request.at.windowPoint
          const [px, py] = [x + ORIGIN.x, y + ORIGIN.y]
          const hit = Object.entries(s.rects).find(
            ([, r]) => px >= r.x && px < r.x + r.width && py >= r.y && py < r.y + r.height,
          )
          return hit ? { delivery: this.#click(hit[0]) } : no('OUT_OF_BOUNDS')
        }
        const ref = request.at.ref
        const id = ref.split('#')[0]!
        if (!this.#nodes().some((n) => n.ref === ref) && !this.faults.ignoresStale) return no('STALE_OBSERVATION')
        const delivery = this.#click(id)
        return { delivery: id === 'slow' ? 'uncertain' : delivery }
      }
      case 'type':
        if (this.faults.refusesType && physical) return no('TARGET_NOT_READY')
        s.body += (this.faults.dropsText ? request.text.slice(1) : request.text).replaceAll('\n', '\r\n')
        return { delivery: 'verified' }
      case 'scroll':
        s.listTop += request.amount
        return { delivery: 'verified' }
      case 'key':
        s.keys.push('S, Control')
        return { delivery: 'verified' }
      case 'drag':
        s.drops++
        return { delivery: 'verified' }
      case 'double_click':
        s.doubleClicks++
        return { delivery: 'verified' }
      default:
        s.foreground = true
        return { delivery: 'verified' }
    }
  }

  trial(headed: boolean): Trial {
    const window = (): WindowInfo => ({
      ...{ id: 'w1', pid: 7, title: LAYOUT.title, active: false, minimized: this.#minimized },
      bounds: { ...FRAME, unit: 'pixel' },
    })
    const driver = {
      capabilities: async () => ({ sessionReady: true }),
      // 이름이 같은 다른 창을 고르면 안 된다
      listWindows: async () => [
        { ...window(), id: 'other', pid: 8 },
        { ...window(), id: 'console', title: 'PowerShell' },
        window(),
      ],
      getTree: async (windowId: string) => ({ windowId, complete: true, nodes: this.#nodes() }),
      releaseAll: async () => 'unsupported',
      capture: async (windowId: string) => ({
        ...{ windowId, path: this.#image, widthPx: FRAME.width, heightPx: FRAME.height },
        windowBounds: window().bounds,
      }),
      act: async (windowId: string, request: ActionRequest, o: { physicalInput: boolean }): Promise<ActionResult> => {
        this.sent.push(`${windowId}:${request.kind}:${o.physicalInput}`)
        return { ...this.#apply(request, o.physicalInput), elapsedMs: 1 }
      },
    } as unknown as DesktopDriver
    const answer = (data: unknown): CallResult => ({ kind: 'answer', ok: true, data, code: '', delivery: '' })
    return {
      driver,
      bench: this,
      headed,
      call: async (args): Promise<CallResult> => {
        this.sent.push(args.join(' '))
        if (args[0] === 'version') return answer({ version: '1.4.1' })
        if (args[0] === 'session') return answer({ session_id: 'run-1' })
        if (args[0] !== '--headed')
          return { kind: 'answer', ok: false, data: null, code: 'POLICY_DENIED', delivery: 'not_delivered' }
        if (this.faults.leavesButton) this.#state.held = [1]
        return { kind: 'no_answer' }
      },
      raw: async (args) => {
        if (args[1] === 'type') {
          const details = { check: 'process_focus', window_title: '다른 창' }
          return JSON.stringify({ ok: false, error: { code: 'ACTION_FAILED', message: '거부', details } })
        }
        if (args[0] !== 'snapshot') return ''
        const children = this.#nodes().map((n) => ({
          ...{ name: n.name, role: n.role, ref_id: n.ref, bounds: n.bounds, states: n.secure ? ['secure'] : [] },
          ...(n.id === 'password' && this.faults.showsPassword ? { value: LAYOUT.password } : {}),
        }))
        return JSON.stringify({ ok: true, data: { tree: { role: 'window', children } } })
      },
      filesWith: async () => [],
      defaultHomeExists: () => false,
    }
  }
}

function fake(t: TestContext, faults: Faults = {}): Fake {
  const dir = mkdtempSync(join(tmpdir(), 'omni-trial-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const shift = faults.captureOffset ?? 0
  const [left, top] = [CLIENT.x - ORIGIN.x + shift, CLIENT.y - ORIGIN.y]
  const inMark = (x: number, y: number, mx: number, my: number) => x >= mx && x < mx + 12 && y >= my && y < my + 12
  const image = png(FRAME.width, FRAME.height, (x, y) =>
    inMark(x, y, left, top) || inMark(x, y, left + CLIENT.width - 12, top + CLIENT.height - 12)
      ? [255, 0, 255]
      : [240, 240, 240],
  )
  writeFileSync(join(dir, 'c.png'), image)
  return new Fake(join(dir, 'c.png'), faults)
}
const failed = (findings: Finding[]) => [...new Set(findings.filter((f) => f.result === 'fail').map((f) => f.id))]
const show = (findings: Finding[]) => JSON.stringify(findings.filter((f) => f.result === 'fail'))

test('정상 드라이버는 모든 항목을 통과하고 시험 창만 조작한다', async (t) => {
  const f = fake(t)
  const { findings, closed } = await runChecks(f.trial(true), CHECKS)
  assert.equal(closed, false)
  assert.deepEqual(failed(findings), [], show(findings))
  assert.deepEqual([...new Set(findings.map((x) => x.id))].sort(), CHECKS.map((c) => c.id).sort())
  assert.ok(f.sent.filter((s) => /:(true|false)$/.test(s)).every((s) => s.startsWith('w1:')))
  assert.match(summarize(findings), /실패한 항목 없음/)
})

test('--headed가 없으면 실제 입력을 요청하지 않는다', async (t) => {
  const f = fake(t)
  const { findings } = await runChecks(f.trial(false), CHECKS)
  assert.deepEqual(failed(findings), [], show(findings))
  assert.ok(findings.some((x) => x.result === 'skipped'))
  assert.ok(!f.sent.some((s) => s.endsWith(':true') || s.includes('--headed')), f.sent.join('\n'))
})

test('고장 난 드라이버는 해당 항목에서 드러난다', async (t) => {
  const cases: [Faults, string][] = [
    [{ lies: true }, 'D03'],
    [{ ignoresStale: true }, 'D04'],
    [{ dropsText: true }, 'D05'],
    [{ leavesButton: true }, 'D07'],
    [{ clicksCover: true }, 'D09'],
    [{ showsPassword: true }, 'D02'],
    [{ captureOffset: 7 }, 'D10'],
  ]
  for (const [faults, id] of cases) {
    const { findings } = await runChecks(fake(t, faults).trial(true), CHECKS)
    assert.ok(failed(findings).includes(id), `${JSON.stringify(faults)} ${show(findings)}`)
  }
})

test('이름 없는 암호란은 위치로 찾고, 암호로 표시됐을 때만 통과한다', async (t) => {
  for (const showsPassword of [false, true]) {
    const { findings } = await runChecks(fake(t, { hidesPasswordName: true, showsPassword }).trial(false), CHECKS)
    const about = (name: string) => findings.find((f) => f.name.startsWith(name))
    assert.equal(about('암호 입력란 구분')?.result, showsPassword ? 'fail' : 'pass')
    assert.equal(about('구조 조회')?.result, showsPassword ? 'fail' : 'pass')
    assert.match(about('암호 입력란 구분')!.detail, /같은 위치의 요소: role=password, .*이름 없음, 참조 있음$/)
  }
})

test('화면 제어 입력이 거부되면 이유를 남기고 다른 창의 제목은 적지 않는다', async (t) => {
  const { findings } = await runChecks(fake(t, { refusesType: true }).trial(true), CHECKS)
  assert.deepEqual(failed(findings), ['D05'])
  const reasons = findings.filter((f) => f.name.startsWith('거부 이유'))
  assert.equal(reasons.length, 5)
  assert.match(reasons[0]!.detail, /ACTION_FAILED: 거부 \{"check":"process_focus"\}$/)
  assert.ok(!JSON.stringify(findings).includes('다른 창'))
})

test('시험 창을 닫으면 다음 조작을 보내지 않고 끝낸다', async (t) => {
  const f = fake(t)
  f.closeAfter = 12
  const { findings, closed } = await runChecks(f.trial(true), CHECKS)
  assert.equal(closed, true)
  const count = f.sent.length
  await assert.rejects(f.state(), WindowClosed)
  assert.equal(f.sent.length, count)
  assert.ok(new Set(findings.map((x) => x.id)).size < CHECKS.length)
})

test('시험 창 배치가 겹치지 않고 이름이 서로 다르다', () => {
  const { items, width, height } = LAYOUT
  assert.equal(new Set(items.map((i) => i.text)).size, items.length)
  for (const [i, a] of items.entries()) {
    const [ax, ay, aw, ah] = a.rect
    assert.ok(ax >= 12 && ay >= 12 && ax + aw <= width - 12 && ay + ah <= height - 12, a.id)
    for (const b of items.slice(i + 1)) {
      const [bx, by, bw, bh] = b.rect
      assert.ok(ax + aw <= bx || bx + bw <= ax || ay + ah <= by || by + bh <= ay, `${a.id} ${b.id}`)
    }
  }
})

test('PNG에서 표시점의 중심을 찾는다', () => {
  const image = decodePng(
    png(100, 80, (x, y) => ((x < 12 && y < 12) || (x >= 88 && y >= 68) ? [255, 0, 255] : [0, 0, 0])),
  )
  assert.deepEqual(findMarkers(image), [
    { x: 6, y: 6 },
    { x: 94, y: 74 },
  ])
  assert.equal(findMarkers(decodePng(png(50, 50, () => [255, 255, 255]))), undefined)
})

/** X11용 시험 창은 화면과 GTK가 있어야 뜬다 */
function canShowGtk(): boolean {
  const check = "import gi; gi.require_version('Gtk', '3.0'); from gi.repository import Gtk; assert Gtk.init_check()[0]"
  return spawnSync('/usr/bin/python3', ['-c', check], { env: { ...process.env, GDK_BACKEND: 'x11' } }).status === 0
}

test(
  '실제 시험 창을 화면에 띄우지 않고 실행해 상태와 명령을 주고받는다',
  { skip: process.platform === 'linux' && !canShowGtk() },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'omni 시험 창-'))
    const window = new TrialWindow(dir, { hidden: true })
    t.after(async () => {
      await window.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })
    const state = await window.state()
    assert.equal(state.visible, false)
    assert.deepEqual([state.client.width, state.client.height], [LAYOUT.width, LAYOUT.height])
    assert.deepEqual(Object.keys(state.rects).sort(), LAYOUT.items.map((i) => i.id).sort())
    assert.deepEqual([state.keys, state.clicks, state.passwordChanged], [[], {}, false])
    if (process.platform === 'win32') assert.match(String(state.session), /^(un)?locked$/)
    for (const name of ['swap-other', 'swap-same', 'reset'] as const) await window.command(name)
    await window.close()
    await assert.rejects(window.state(), WindowClosed)
  },
)

test(
  '제어 중 표시를 화면과 커서를 바꾸지 않고 준비하고 끝낸다',
  { skip: process.platform !== 'win32' && 'Windows 전용' },
  async () => {
    const indicator = await Indicator.start({ pid: process.pid }, { hidden: true })
    assert.ok(indicator)
    indicator.follow('0')
    await indicator.point({ x: 1, y: 1 })
    assert.equal(indicator.ended, false)
    assert.equal(await indicator.stop(), true)
  },
)
