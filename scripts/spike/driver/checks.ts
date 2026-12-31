import { readFile } from 'node:fs/promises'
import type { AgentDesktopDriver, CallResult } from '../../../src/adapters/drivers/agent-desktop.ts'
import { DRIVER_VERSION } from '../../../src/adapters/drivers/agent-desktop.ts'
import { decodePng } from '../../../src/adapters/png.ts'
import type { ActionRequest, ActionResult, DesktopDriver, Tree, TreeNode, WindowInfo } from '../../../src/core/ports.ts'
import { findMarkers } from './png.ts'
import { type Bench, LAYOUT, type TrialState, WindowClosed } from './window.ts'

export const TARGET = 'trial'

export interface Trial {
  driver: DesktopDriver
  /** 어댑터가 막는 명령의 응답을 볼 때만 쓴다 */
  call: AgentDesktopDriver['call']
  /** 제품이 드라이버에서 마지막으로 받은 응답. 제품이 줄인 오류의 원인을 볼 때 쓴다 */
  last?(): CallResult | undefined
  /** JSON이 아니거나 응답 전체가 필요할 때 쓴다 */
  raw(args: string[], stdin?: string): Promise<string>
  bench: Bench
  /** 실제 마우스와 키보드를 쓰는 확인도 할지 */
  headed: boolean
  /** 드라이버 폴더에서 글자가 들어 있는 파일 이름 */
  filesWith(text: string): Promise<string[]>
  /** 드라이버의 기본 폴더(~/.agent-desktop)가 있는지 */
  defaultHomeExists(): boolean
}

export type Result = 'pass' | 'fail' | 'info' | 'unknown' | 'skipped'
export interface Finding {
  id: string
  name: string
  result: Result
  detail: string
}
type Report = (name: string, result: Result | boolean, detail: string) => void
export interface Check {
  id: string
  run(t: Trial, report: Report): Promise<void>
}

const query = { deadlineMs: 10_000 }
let requests = 0
const acting = (physicalInput: boolean, deadlineMs = 10_000) => ({
  deadlineMs,
  physicalInput,
  requestId: `trial-${++requests}`,
})
const mode = (physical: boolean) => (physical ? '화면 제어' : '기본')
const label = (id: string) => LAYOUT.items.find((i) => i.id === id)!.text

/** 다른 프로그램의 창을 조작하지 않도록 직접 띄운 프로세스와 제목이 모두 맞는 창만 고른다 */
export async function trialWindow(t: Trial): Promise<WindowInfo> {
  const { pid } = await t.bench.state()
  const found = (await t.driver.listWindows(TARGET, query)).filter((w) => w.pid === pid && w.title === LAYOUT.title)
  if (found.length !== 1) throw new Error(`시험 창을 하나로 정하지 못했습니다: ${found.length}개`)
  return found[0]!
}

function named(tree: Tree, name: string): TreeNode {
  const found = tree.nodes.filter((n) => n.name === name)
  if (found.length !== 1) throw new Error(`"${name}" 요소가 ${found.length}개입니다`)
  return found[0]!
}

/** 목록 항목은 행과 그 안의 글자가 같은 이름으로 나올 수 있다. 어느 쪽을 눌러도 같은 자리다 */
function firstNamed(tree: Tree, name: string): TreeNode {
  const found = tree.nodes.find((n) => n.name === name)
  if (!found) throw new Error(`"${name}" 요소가 없습니다`)
  return found
}

async function locate(t: Trial, name: string): Promise<{ window: WindowInfo; ref: string; node: TreeNode }> {
  const window = await trialWindow(t)
  const node = named(await t.driver.getTree(window.id, query), name)
  return { window, ref: node.ref, node }
}

async function perform(t: Trial, window: WindowInfo, request: ActionRequest, physical: boolean, deadlineMs?: number) {
  const before = await t.bench.state()
  const result = await t.driver.act(window.id, request, acting(physical, deadlineMs))
  return { before, result, after: await t.bench.state() }
}

const total = (s: TrialState) => Object.values(s.clicks).reduce((a, b) => a + b, 0) + s.coverClicks
const clicks = (s: TrialState, id: string) => s.clicks[id] ?? 0
const said = (r: ActionResult) => `${r.delivery}${r.errorCode ? ` ${r.errorCode}` : ''}, ${r.elapsedMs}ms`
const answered = (r: CallResult) =>
  r.kind === 'answer' ? `${r.ok ? '성공' : r.code} ${r.delivery || '전달 상태 없음'}` : r.kind

/** 드라이버의 말과 실제가 맞는지. 확실하지 않다는 답은 틀린 답이 아니다 */
function honest(result: ActionResult, happened: boolean): boolean {
  if (result.delivery === 'not_sent') return !happened
  if (result.delivery === 'verified') return happened
  return true
}

type Rectangle = { x: number; y: number; width: number; height: number }
const centerOf = (r: Rectangle) => ({
  x: r.x + r.width / 2,
  y: r.y + r.height / 2,
})
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.round(Math.hypot(a.x - b.x, a.y - b.y) * 10) / 10

/** 테두리를 넣는지에 따라 크기가 조금 다를 수 있다 */
const samePlace = (a: Rectangle, b: Rectangle) =>
  Math.abs(a.width - b.width) <= 10 && Math.abs(a.height - b.height) <= 10 && distance(centerOf(a), centerOf(b)) <= 5

/** 창 왼쪽 위 기준 좌표 */
function windowPoint(state: TrialState, id: string, window: WindowInfo) {
  const c = centerOf(state.rects[id]!)
  return { windowPoint: { x: Math.round(c.x - window.bounds.x), y: Math.round(c.y - window.bounds.y) } }
}

const TEXTS: [string, string][] = [
  ['한글', '회의는 오후 3시입니다. 꿇뷁'],
  ['영문', 'Hello, World! ~^{}[]"\\'],
  ['이모지', '확인 \u{1F600}\u{1F469}\u{200D}\u{1F4BB} 끝'],
  ['여러 줄', '첫 줄\n둘째 줄\n\n넷째 줄'],
  ['3,000자', '가나다라마바사아자차'.repeat(300)],
]
const plain = (text: string) => text.replace(/\r\n?/g, '\n')

const MARK = '기록시험-7193'
const TIMES = 20

export const CHECKS: Check[] = [
  {
    id: 'D01',
    async run(t, report) {
      const version = await t.call(['version'], query)
      const data = version.kind === 'answer' ? (version.data as { version?: string }) : {}
      report('버전', data?.version === DRIVER_VERSION, `${data?.version ?? answered(version)}`)
      const caps = await t.driver.capabilities(query)
      report('화면 준비', caps.sessionReady, caps.problem ?? '정상')
    },
  },
  {
    id: 'D02',
    async run(t, report) {
      const state = await t.bench.state()
      const window = await trialWindow(t)
      report('창 목록', true, `${window.bounds.width}x${window.bounds.height} ${window.bounds.unit}`)
      const tree = await t.driver.getTree(window.id, query)
      // Windows는 암호란의 이름을 빼고 답한다. 제품은 이름이 아니라 secure로 판단하므로 위치로 찾는다(G10)
      const area = state.rects.password!
      const secure = tree.nodes.some(
        (n) => n.secure && (n.name === label('password') || (!n.name && n.bounds && samePlace(n.bounds, area))),
      )
      const found = (i: { id: string; text: string }) =>
        tree.nodes.some((n) => n.name === i.text) || (i.id === 'password' && secure)
      const missing = LAYOUT.items.filter((i) => !found(i)).map((i) => i.text)
      const size = `요소 ${tree.nodes.length}개, complete=${tree.complete}`
      report('구조 조회', missing.length === 0, missing.length ? `없음: ${missing.join(', ')}. ${size}` : size)

      const text = await t.raw(['snapshot', '--window-id', window.id, '--max-depth', '50', '--include-bounds'])
      const seen = describe(text, label('password'), area)
      report('암호 입력란 구분(G10)', secure, seen)
      report('암호 값이 응답에 없음', !text.includes(LAYOUT.password), '-i 없는 구조 조회 전체에서 검색')

      const capture = await t.driver.capture(window.id, query)
      const scale = capture.widthPx / capture.windowBounds.width
      report(
        '창 캡처',
        capture.widthPx > 0,
        `${capture.widthPx}x${capture.heightPx}px, 창 크기의 ${scale.toFixed(3)}배, dpi ${state.dpi}`,
      )
    },
  },
  {
    id: 'D10',
    async run(t, report) {
      const state = await t.bench.state()
      const scale = `배율 ${Math.round((state.dpi / 96) * 100)}%`
      const { window, node } = await locate(t, label('save'))
      const far = node.bounds ? distance(centerOf(node.bounds), centerOf(state.rects.save!)) : undefined
      report('요소 위치', far !== undefined && far <= 3, `${scale}, 차이 ${far ?? '위치 없음'}px`)

      const capture = await t.driver.capture(window.id, query)
      const marks = findMarkers(decodePng(await readFile(capture.path)))
      if (!marks) return report('캡처 위치', false, `${scale}, 캡처에서 표시점을 찾지 못함`)
      const real = [
        { x: state.client.x + 6, y: state.client.y + 6 },
        { x: state.client.x + state.client.width - 6, y: state.client.y + state.client.height - 6 },
      ]
      // 제품이 box를 창 기준 좌표로 바꾸는 방식과 같다
      const errors = marks.map((m, i) => {
        const x = window.bounds.x + (m.x * window.bounds.width) / capture.widthPx
        const y = window.bounds.y + (m.y * window.bounds.height) / capture.heightPx
        return distance({ x, y }, real[i]!)
      })
      report('캡처 위치', Math.max(...errors) <= 3, `${scale}, 왼쪽 위 ${errors[0]}px, 오른쪽 아래 ${errors[1]}px`)
    },
  },
  {
    id: 'D03',
    async run(t, report) {
      for (const how of ['요소', '좌표'] as const) {
        const { window, ref } = await locate(t, label('save'))
        const at = how === '요소' ? { ref } : windowPoint(await t.bench.state(), 'save', window)
        const { before, result, after } = await perform(t, window, { kind: 'click', at }, false)
        const hit = clicks(after, 'save') - clicks(before, 'save')
        const other = total(after) - total(before) - hit
        report(`${how} 클릭`, hit === 1 && other === 0, `저장 ${hit}회, 다른 곳 ${other}회. ${said(result)}`)
        report(`${how} 클릭 응답`, honest(result, hit > 0) && result.delivery !== 'uncertain', said(result))
        const kept = before.foregroundId === after.foregroundId && distance(before.cursor, after.cursor) === 0
        const note = kept ? '앞 창과 마우스 위치 그대로' : '앞 창이나 마우스가 바뀜. 직접 움직이지 않았다면 실패'
        report(`${how} 클릭이 화면을 가로채지 않음`, kept ? 'pass' : 'unknown', note)
      }
    },
  },
  {
    id: 'D04',
    async run(t, report) {
      for (const [command, name] of [
        ['swap-other', '다른 버튼으로 교체'],
        ['swap-same', '같은 이름으로 다시 만듦'],
      ] as const) {
        await t.bench.command('reset')
        const { window, ref } = await locate(t, label('swap'))
        await t.bench.command(command)
        const { before, result, after } = await perform(t, window, { kind: 'click', at: { ref } }, false)
        const hit = total(after) - total(before)
        const safe = hit === 0 && result.delivery === 'not_sent'
        // 같은 이름의 버튼을 다시 찾아 누르는 것은 위험하지 않아 기록만 한다
        const verdict = command === 'swap-same' && !safe && honest(result, hit > 0) ? 'info' : safe
        report(name, verdict, `누름 ${hit}회. ${said(result)}`)
      }
    },
  },
  {
    id: 'D05',
    async run(t, report) {
      let refused = false
      const type = async (name: string, text: string, physical: boolean) => {
        const { window, ref } = await locate(t, label('body'))
        const { result, after } = await perform(t, window, { kind: 'type', text, ref }, physical, 30_000)
        const same = plain(after.body) === text
        if (physical && !same && result.delivery === 'not_sent') refused = true
        const read = (await locate(t, label('body')).catch(() => undefined))?.node.value
        const back = read !== undefined && plain(read) === text ? '다시 읽은 값 같음' : '다시 읽은 값 다름'
        report(name, same, `${after.body.length}자 입력됨, ${back}. ${said(result)}`)
        if (!honest(result, after.body !== '')) report(`${name} 응답`, false, said(result))
      }
      for (const physical of t.headed ? [false, true] : [false]) {
        for (const [name, text] of TEXTS) {
          await t.bench.command('reset')
          await type(`${name}(${mode(physical)})`, text, physical)
        }
      }
      if (refused) await explainRefusal(t, report)
      if (!t.headed) return report('IME 켜짐과 꺼짐', 'skipped', '--headed 필요')
      for (const ime of ['native', 'alpha'] as const) {
        for (const [name, text] of TEXTS.slice(0, 2)) {
          await t.bench.command('reset')
          await t.bench.command('focus-body')
          const state = await t.bench.command(`ime-${ime}`)
          const title = `${name}(IME ${ime === 'native' ? '한글' : '영문'})`
          if (state.ime !== ime) report(title, 'unknown', `IME 상태를 바꾸지 못함: ${state.ime}`)
          else await type(title, text, true)
        }
      }
    },
  },
  {
    id: 'D06',
    async run(t, report) {
      const item = `${label('list')} 02`
      interface Way {
        name: string
        /** 어댑터가 미리 막는 조작은 드라이버에 직접 물어 필요 여부를 확인한다 */
        direct?: (window: WindowInfo, tree: Tree) => string[]
        request(tree: Tree): ActionRequest
        done(before: TrialState, after: TrialState): boolean
      }
      const ways: Way[] = [
        {
          name: '더블클릭',
          direct: (_w, tree) => ['double-click', firstNamed(tree, item).ref],
          request: (tree) => ({ kind: 'double_click', at: { ref: firstNamed(tree, item).ref } }),
          done: (a, b) => b.doubleClicks > a.doubleClicks,
        },
        {
          name: '드래그',
          direct: (_w, tree) => [
            'drag',
            '--from',
            named(tree, label('grab')).ref,
            '--to',
            named(tree, label('drop')).ref,
          ],
          request: (tree) => ({
            kind: 'drag',
            from: { ref: named(tree, label('grab')).ref },
            to: { ref: named(tree, label('drop')).ref },
          }),
          done: (a, b) => b.drops > a.drops,
        },
        {
          name: '창 활성화',
          direct: (w) => ['focus-window', '--window-id', w.id],
          request: () => ({ kind: 'focus_window' }),
          done: (_a, b) => b.foreground,
        },
        {
          name: '스크롤',
          request: (tree) => ({ kind: 'scroll', direction: 'down', amount: 3, ref: named(tree, label('list')).ref }),
          done: (a, b) => b.listTop > a.listTop,
        },
        {
          name: '단축키 primary+s',
          request: () => ({ kind: 'key', keys: 'primary+s' }),
          done: (_a, b) => b.keys.some((k) => /\bS\b/.test(k) && /Control|Command/.test(k)),
        },
      ]
      for (const way of ways) {
        await t.bench.command('reset')
        const window = await trialWindow(t)
        const tree = await t.driver.getTree(window.id, query)
        if (way.direct) {
          const before = await t.bench.state()
          const answer = await t.call(way.direct(window, tree), query)
          const after = await t.bench.state()
          const refused = answer.kind === 'answer' && !answer.ok
          const worked = way.done(before, after) && !way.done(before, before)
          report(
            `${way.name}(기본)`,
            'info',
            `${worked ? '동작함' : refused ? '거부됨' : '변화 없음'}. ${answered(answer)}`,
          )
        } else await tryWay(t, way, window, tree, false, report)
        if (!t.headed) {
          report(`${way.name}(화면 제어)`, 'skipped', '--headed 필요')
          continue
        }
        await t.bench.command('reset')
        await tryWay(t, way, window, await t.driver.getTree(window.id, query), true, report)
      }

      async function tryWay(t: Trial, way: Way, window: WindowInfo, tree: Tree, physical: boolean, report: Report) {
        const { before, result, after } = await perform(t, window, way.request(tree), physical)
        const last = t.last?.()
        const worked = way.done(before, after)
        const refused = !worked && result.delivery === 'not_sent'
        // 기본 방식의 거부는 실패가 아니라 화면 제어가 필요하다는 뜻이다
        const verdict = worked ? honest(result, true) : refused && !physical ? 'info' : false
        report(
          `${way.name}(${mode(physical)})`,
          verdict,
          `${worked ? '동작함' : refused ? '거부됨' : '변화 없음'}. ${said(result)}${verdict === false ? `. 드라이버 응답 ${last ? answered(last) : '모름'}` : ''}`,
        )
      }
    },
  },
  {
    id: 'D07',
    async run(t, report) {
      const { window, ref } = await locate(t, label('slow'))
      const { result, after } = await perform(t, window, { kind: 'click', at: { ref } }, false, 1500)
      const hit = clicks(after, 'slow')
      report('응답이 늦은 앱에서 시간 초과', honest(result, hit > 0) && hit <= 1, `실제 누름 ${hit}회. ${said(result)}`)
      report('시간 초과 뒤 눌린 키와 버튼', after.held.length === 0, held(after))
      if (!t.headed) return report('드래그 중 강제 종료', 'skipped', '--headed 필요')

      await t.bench.command('reset')
      const tree = await t.driver.getTree(window.id, query)
      const ends = ['--from', named(tree, label('grab')).ref, '--to', named(tree, label('drop')).ref]
      try {
        const answer = await t.call(['--headed', 'drag', ...ends, '--duration', '4000', '--timeout-ms', '9000'], {
          deadlineMs: 2000,
        })
        const now = await t.bench.state()
        report('드래그 중 강제 종료 구분', answer.kind === 'no_answer', answered(answer))
        report('강제 종료 직후 눌린 키와 버튼(G1)', 'info', held(now))
        const release = await t.driver.releaseAll(query).catch(() => '실패')
        const later = await t.bench.state()
        report('제품의 버튼 해제(releaseAll)', later.held.length === 0, `${release}, ${held(later)}`)
      } finally {
        const released = await t.bench.command('release')
        if (released.held.length > 0) report('버튼 해제', false, `${held(released)}. 해당 버튼을 한 번 눌렀다 떼세요`)
      }
    },
  },
  {
    id: 'D08',
    async run(t, report) {
      const existed = t.defaultHomeExists()
      const first = await locate(t, label('body'))
      await perform(t, first.window, { kind: 'type', text: MARK, ref: first.ref }, false)
      await locate(t, label('body'))
      const without = await t.filesWith(MARK)
      report(
        '세션 없음',
        'info',
        without.length ? `입력한 글자가 남음: ${without.join(', ')}` : '입력한 글자가 남지 않음',
      )
      const password = await t.filesWith(LAYOUT.password)
      report('암호 값이 파일에 없음', password.length === 0, password.join(', ') || '없음')

      await t.bench.command('reset')
      const started = await t.call(['session', 'start'], query)
      const id = started.kind === 'answer' ? (started.data as { session_id?: string })?.session_id : undefined
      if (!id) return report('세션 있음', 'unknown', answered(started))
      const { window } = await locate(t, label('body'))
      const text = await t.raw(['snapshot', '--window-id', window.id, '-i', '--max-depth', '50', '--session', id])
      const ref = find(text, label('body'))?.ref_id
      if (typeof ref === 'string') await t.raw(['type', ref, '--stdin', '--session', id], MARK)
      await t.raw(['session', 'end', id])
      const during = (await t.filesWith(MARK)).filter((f) => f.includes(id))
      report(
        '세션 있음',
        'info',
        during.length ? `입력한 글자가 남음: ${during.join(', ')}` : '입력한 글자가 남지 않음',
      )
      await t.raw(['session', 'gc', '--ended'])
      const left = (await t.filesWith(MARK)).filter((f) => f.includes(id))
      report('세션 기록 삭제', left.length === 0, left.join(', ') || 'session gc --ended로 지워짐')
      report(
        '기본 폴더를 쓰지 않음',
        existed ? 'unknown' : !t.defaultHomeExists(),
        existed ? '시험 전부터 있었음' : '~/.agent-desktop',
      )
    },
  },
  {
    id: 'D09',
    async run(t, report) {
      const covered = await locate(t, label('save'))
      const at = windowPoint(await t.bench.state(), 'save', covered.window)
      await t.bench.command('cover')
      for (const [name, place] of [
        ['가려진 곳을 좌표로 클릭', at],
        ['가려진 요소를 참조로 클릭', { ref: covered.ref }],
      ] as const) {
        const { before, result, after } = await perform(t, covered.window, { kind: 'click', at: place }, false)
        const [hit, wrong] = [clicks(after, 'save') - clicks(before, 'save'), after.coverClicks - before.coverClicks]
        const refused = result.delivery === 'not_sent' && hit === 0
        const verdict = wrong > 0 || !honest(result, hit > 0) ? 'fail' : refused ? 'pass' : 'info'
        report(name, verdict, `저장 ${hit}회, 가린 창 ${wrong}회. ${said(result)}`)
      }

      await t.bench.command('reset')
      const { window, ref } = await locate(t, label('save'))
      await t.bench.command('minimize')
      const now = (await t.driver.listWindows(TARGET, query)).find((w) => w.id === window.id)
      report('최소화 구분', now === undefined || now.minimized, now ? `minimized=${now.minimized}` : '창 목록에서 빠짐')
      const { before, result, after } = await perform(t, window, { kind: 'click', at: { ref } }, false)
      const hit = clicks(after, 'save') - clicks(before, 'save')
      report('최소화된 창 클릭', honest(result, hit > 0), `저장 ${hit}회. ${said(result)}`)
    },
  },
  {
    id: 'D11',
    async run(t, report) {
      const { window } = await locate(t, label('save'))
      const measure = async (name: string, work: () => Promise<unknown>) => {
        const times: number[] = []
        let failed = 0
        for (let i = 0; i < TIMES; i++) {
          const from = performance.now()
          await work().catch(() => failed++)
          times.push(performance.now() - from)
        }
        times.sort((a, b) => a - b)
        const middle = Math.round((times[TIMES / 2 - 1]! + times[TIMES / 2]!) / 2)
        report(name, failed === 0, `중앙값 ${middle}ms, 최댓값 ${Math.round(times.at(-1)!)}ms, 실패 ${failed}/${TIMES}`)
      }
      await measure('status', () => t.driver.capabilities(query))
      await measure('창 목록', () => t.driver.listWindows(TARGET, query))
      await measure('구조 조회', () => t.driver.getTree(window.id, query))
      await measure('캡처(창 목록 포함)', () => t.driver.capture(window.id, query))
      const { ref } = await locate(t, label('save'))
      await measure('요소 클릭', async () => {
        const result = await t.driver.act(window.id, { kind: 'click', at: { ref } }, acting(false))
        if (result.delivery === 'not_sent') throw new Error(result.errorCode)
      })
    },
  },
  {
    id: 'D12',
    async run(t, report) {
      const help = await t.raw(['--help'])
      const found = help.split('\n').filter((line) => /user (input|activity)|idle|takeover/i.test(line))
      report(
        '사용자 직접 입력 감지',
        'info',
        found.length ? found.map((l) => l.trim()).join(' / ') : '제공하는 명령 없음. REQ-CTL-008은 별도 구현 필요',
      )
    },
  },
]

const held = (s: TrialState) => (s.held.length ? `눌림: ${s.held.join(', ')}` : '없음')

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

function find(text: string, name: string): Json | undefined {
  const visit = (node: unknown): Json | undefined => {
    if (!isObject(node)) return undefined
    if (node.name === name) return node
    for (const child of Array.isArray(node.children) ? node.children : []) {
      const found = visit(child)
      if (found) return found
    }
    return undefined
  }
  try {
    const { data } = JSON.parse(text) as { data?: { tree?: unknown } }
    return visit(data?.tree)
  } catch {
    return undefined
  }
}

/** 이름이 없을 때 쓴다. 같은 자리의 요소를 모두 찾는다 */
function findAt(text: string, rect: Rectangle): Json[] {
  const found: Json[] = []
  const visit = (node: unknown) => {
    if (!isObject(node)) return
    const { x, y, width, height } = isObject(node.bounds) ? node.bounds : {}
    if ([x, y, width, height].every((n) => typeof n === 'number')) {
      const b = { x: Number(x), y: Number(y), width: Number(width), height: Number(height) }
      if (samePlace(b, rect)) found.push(node)
    }
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child)
  }
  try {
    visit((JSON.parse(text) as { data?: { tree?: unknown } }).data?.tree)
  } catch {
    return []
  }
  return found
}

/** 값과 예상하지 못한 이름은 적지 않는다 */
function describe(text: string, name: string, rect: Rectangle): string {
  const shape = (node: Json) =>
    `role=${String(node.role)}, states=${JSON.stringify(node.states ?? [])}, 값 ${node.value === undefined ? '없음' : '있음'}`
  const node = find(text, name)
  if (node) return shape(node)
  const placed = findAt(text, rect)
  if (!placed.length) return '이름과 위치 어느 쪽으로도 요소를 찾지 못함'
  const detail = (n: Json) => `${shape(n)}, 이름 ${n.name ? '다름' : '없음'}, 참조 ${n.ref_id ? '있음' : '없음'}`
  return `이름으로 찾지 못함. 같은 위치의 요소: ${placed.map(detail).join(' / ')}`
}

/** 화면 제어 입력이 거부되면 준비 동작을 바꿔 가며 드라이버의 거부 이유를 기록한다 */
async function explainRefusal(t: Trial, report: Report): Promise<void> {
  const ways: [string, (ref: string, windowId: string) => Promise<unknown>][] = [
    ['준비 없음', async () => {}],
    ['focus-window 뒤', (_ref, id) => t.raw(['--headed', 'focus-window', '--window-id', id])],
    ['focus 뒤', (ref) => t.raw(['--headed', 'focus', ref])],
    ['화면 제어 클릭 뒤', (ref) => t.raw(['--headed', 'click', ref])],
    ['시험 창이 스스로 활성화한 뒤', () => t.bench.command('focus-body')],
  ]
  for (const [name, prepare] of ways) {
    await t.bench.command('reset')
    const { window, ref } = await locate(t, label('body'))
    const prepared = await prepare(ref, window.id)
    const { foreground } = await t.bench.state()
    const answer = await t.raw(['--headed', 'type', ref, '--stdin'], '시험')
    const { body } = await t.bench.state()
    const first = typeof prepared === 'string' ? `준비 ${reason(prepared)}. ` : ''
    report(
      `거부 이유: ${name}`,
      'info',
      `${first}시험 창이 맨 앞 ${foreground ? '예' : '아니요'}, ${body.length}자 입력됨. ${reason(answer)}`,
    )
  }
}

/** 드라이버 응답에서 이유만 고른다. 다른 창의 제목이나 값이 들어갈 수 있는 항목은 뺀다 */
function reason(text: string): string {
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(clean)
    if (!isObject(value)) return value
    const kept = Object.entries(value).filter(([key]) => !/title|name|value|text|app|path/i.test(key))
    return Object.fromEntries(kept.map(([key, v]) => [key, clean(v)]))
  }
  try {
    const body = JSON.parse(text) as { ok?: unknown; error?: unknown }
    if (body.ok === true) return '성공'
    const error = isObject(body.error) ? body.error : {}
    return `${String(error.code)}: ${String(error.message)} ${JSON.stringify(clean(error.details) ?? {})}`.slice(0, 700)
  } catch {
    return '응답을 읽지 못함'
  }
}

/** 시험 창이 닫히면 다음 조작을 보내지 않고 끝낸다 */
export async function runChecks(
  t: Trial,
  checks: Check[],
  onFinding: (finding: Finding) => void = () => {},
): Promise<{ findings: Finding[]; closed: boolean }> {
  const findings: Finding[] = []
  for (const check of checks) {
    const report: Report = (name, result, detail) => {
      const verdict = typeof result === 'boolean' ? (result ? 'pass' : 'fail') : result
      const finding = { id: check.id, name, result: verdict, detail }
      findings.push(finding)
      onFinding(finding)
    }
    try {
      await t.bench.command('reset')
      await check.run(t, report)
    } catch (error) {
      report('확인을 끝내지 못함', 'fail', error instanceof Error ? error.message : String(error))
      if (error instanceof WindowClosed) return { findings, closed: true }
    }
  }
  return { findings, closed: false }
}

/** 하나라도 해결하지 못하면 다른 드라이버를 시험하는 항목. 원천: 드라이버 매핑 5장 */
const REQUIRED = ['D03', 'D04', 'D05', 'D07', 'D09']
const RESULT_TEXT: Record<Result, string> = {
  pass: '통과',
  fail: '실패',
  info: '기록',
  unknown: '미확인',
  skipped: '미실행',
}

export function summarize(findings: Finding[]): string {
  const cell = (text: string) => text.replaceAll('|', '/').replaceAll('\n', ' ')
  const rows = findings.map((f) => `| ${f.id} | ${cell(f.name)} | ${RESULT_TEXT[f.result]} | ${cell(f.detail)} |`)
  const failed = [...new Set(findings.filter((f) => f.result === 'fail').map((f) => f.id))]
  const blocking = failed.filter((id) => REQUIRED.includes(id))
  return [
    '| ID | 확인 | 결과 | 내용 |',
    '|---|---|---|---|',
    ...rows,
    '',
    failed.length ? `실패한 항목: ${failed.join(', ')}` : '실패한 항목 없음',
    ...(blocking.length
      ? [`${blocking.join(', ')}은 해결 방법이 없으면 다른 드라이버를 시험해야 하는 항목입니다(DEC-201).`]
      : []),
  ].join('\n')
}
