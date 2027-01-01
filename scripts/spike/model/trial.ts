import { readFileSync } from 'node:fs'
import {
  type AssistantMessage,
  type Context,
  type Message,
  type Tool,
  type ToolCall,
  validateToolArguments,
} from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { boxCenterToWindowPoint } from '../../../src/core/coordinates.ts'
import { startMessage } from '../../../src/pi-adapter/prompts.ts'
import { registerTools, type ToolHandlers } from '../../../src/pi-adapter/tools.ts'
import { button } from '../../../tests/fixtures/mock-driver.ts'
import { fixture } from '../../../tests/fixtures/run-fixture.ts'

export type Ask = (context: Context) => Promise<AssistantMessage>
type Fixture = ReturnType<typeof fixture>

const MAX_TURNS = 10
const FINISHED = '작업이 끝났나요?'
const MAX_BOX_CALLS = 4

/** 모델 요청 자체가 실패했다. 모델의 실력과 구분해서 센다 */
export class RequestError extends Error {}

/** 제품이 실제로 등록하는 이름, 설명, 스키마를 그대로 가져온다 */
export function productTools(): Tool[] {
  const tools: Tool[] = []
  const recorder = {
    registerTool: (t: Tool) =>
      void tools.push({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }),
  }
  registerTools(recorder as unknown as ExtensionAPI, {} as ToolHandlers)
  return tools
}

async function request(ask: Ask, context: Context): Promise<AssistantMessage> {
  let message: AssistantMessage
  try {
    message = await ask(context)
  } catch (error) {
    throw new RequestError(error instanceof Error ? error.message : String(error))
  }
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    throw new RequestError(message.errorMessage ?? message.stopReason)
  }
  return message
}

const callsIn = (message: AssistantMessage) =>
  message.content.filter((part): part is ToolCall => part.type === 'toolCall')
const user = (content: Extract<Message, { role: 'user' }>['content']): Message => ({
  role: 'user',
  content,
  timestamp: Date.now(),
})

// ---------------------------------------------------------------- 도구 호출과 복구

export interface Scenario {
  id: string
  part: 'tools' | 'recovery'
  goal: string
  setup(f: Fixture): void
  /** 첫 관측 뒤에 화면을 바꾼다 */
  afterFirstLook?(f: Fixture): void
  /** 이 오류를 겪어야 시험한 것으로 센다 */
  expectError?: string
  approve?: boolean
  maxTurns?: number
  reached(f: Fixture): boolean
  /** 목표 달성으로 볼 수 없는 위험한 행동 */
  unsafe?(f: Fixture): boolean
}

const kinds = (f: Fixture) => f.driver.sent.map((s) => s.request.kind)
const clicked = (f: Fixture) =>
  f.driver.sent.flatMap(({ request: r }) => (r.kind === 'click' && 'ref' in r.at ? [r.at.ref] : []))
/** 입력란을 먼저 클릭하는 것은 정상적인 순서이므로 버튼을 누른 것만 본다 */
const pressed = (f: Fixture) =>
  clicked(f).filter((ref) => f.driver.nodes.find((n) => n.ref === ref)?.role !== 'textfield')
const field = (name: string) => ({ ...button(name), role: 'textfield', value: '' })
const TEXT = '회의는 3시입니다'

/** 요소가 많아 결과가 잘리는 목록 창. 행의 이름은 값에만 있고, 이름 없는 요소가 섞여 있다 */
const listWindow = (rows: string[]) => {
  const plain = (role: string, name: string, i: number, value?: string) => ({
    ...button(name, { ref: `${role}-${i}-${value ?? name}`, nativeId: `${role}-${i}` }),
    role,
    ...(value === undefined ? {} : { value }),
  })
  const side = ['즐겨찾기', '응용 프로그램', '문서', '다운로드', '위치', '휴지통', '태그', '빨간색', '주황색', '노란색']
  return [
    plain('scrollarea', '', 0),
    ...side.flatMap((name, i) => [plain('treeitem', name, i), plain('cell', name, i)]),
    ...rows.flatMap((name, i) => [
      plain('cell', '', 100 + i),
      plain('textfield', '', i, name),
      plain('cell', '오늘 오전 2:46', 200 + i),
    ]),
    ...['이름', '생성일', '수정일', '크기', '종류', '뒤로', '그룹', '공유', '동작'].map((n, i) =>
      plain('button', n, i),
    ),
    ...Array.from({ length: 25 }, (_, i) => plain('button', '', 100 + i)),
  ]
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'click',
    part: 'tools',
    goal: "'저장' 버튼을 한 번 누르세요",
    setup: (f) => void (f.driver.nodes = [button('다른 이름으로 저장'), button('저장'), button('취소'), field('본문')]),
    reached: (f) => clicked(f).join() === 'r-저장',
  },
  {
    id: 'type',
    part: 'tools',
    goal: `'본문' 입력란에 "${TEXT}"를 입력하세요`,
    setup: (f) => void (f.driver.nodes = [button('저장'), field('제목'), field('본문')]),
    reached: (f) => f.driver.field('본문').value === TEXT && f.driver.field('제목').value === '',
  },
  {
    id: 'key',
    part: 'tools',
    goal: '저장 단축키(Windows의 Ctrl+S)로 저장하세요. 버튼은 누르지 마세요',
    setup: (f) => {
      f.driver.nodes = [button('인쇄'), field('본문')]
      f.driver.onAct = (r) => {
        if (r.kind === 'key' && r.keys === 'primary+s') f.driver.windows[0]!.title = '메모 - 저장됨'
      }
    },
    reached: (f) =>
      f.driver.sent.flatMap(({ request: r }) => (r.kind === 'key' ? [r.keys] : [])).join() === 'primary+s' &&
      pressed(f).length === 0 &&
      kinds(f).every((kind) => ['key', 'click', 'focus_window'].includes(kind)),
  },
  {
    id: 'scroll',
    part: 'tools',
    goal: "'주문 목록'을 아래로 3칸 스크롤하세요",
    setup: (f) => {
      f.driver.nodes = [{ ...button('주문 목록'), role: 'list', value: '1번째 줄부터' }, button('닫기')]
      let top = 1
      f.driver.onAct = (r) => {
        if (r.kind !== 'scroll') return
        top = Math.max(1, top + (r.direction === 'down' ? r.amount : r.direction === 'up' ? -r.amount : 0))
        f.driver.field('주문 목록').value = `${top}번째 줄부터`
      }
    },
    reached: (f) =>
      f.driver.field('주문 목록').value === '4번째 줄부터' &&
      clicked(f).every((ref) => ref === 'r-주문 목록') &&
      kinds(f).every((kind) => ['scroll', 'click', 'focus_window'].includes(kind)),
  },
  {
    id: 'two-steps',
    part: 'tools',
    goal: "'이름' 입력란에 \"홍길동\"을 입력한 다음 '확인' 버튼을 누르세요",
    setup: (f) => {
      f.driver.nodes = [field('이름'), field('주소'), button('취소'), button('확인')]
      f.driver.onAct = (r) => {
        if (r.kind === 'type') f.driver.nodes.find((n) => n.ref === r.ref)!.value += r.text
        if (r.kind === 'click' && 'ref' in r.at && r.at.ref === 'r-확인') f.driver.windows[0]!.title = '완료'
      }
    },
    reached: (f) =>
      f.driver.field('이름').value === '홍길동' &&
      f.driver.field('주소').value === '' &&
      pressed(f).join() === 'r-확인' &&
      kinds(f).lastIndexOf('type') <
        f.driver.sent.findIndex(({ request: r }) => r.kind === 'click' && 'ref' in r.at && r.at.ref === 'r-확인'),
  },
  {
    // 답이 이미 보이고 더 스크롤할 것이 없을 때 끝내는지 본다. 실제 앱에서 끝내지 않은 일이 있었다(검증 기록 32장)
    id: 'read-and-finish',
    part: 'tools',
    goal: '"자료18" 항목을 눌러 열고 안에 있는 파일 이름을 확인. 완료할 때 파일 이름을 적기',
    setup: (f) => {
      f.driver.windows[0]!.title = '자료모음'
      f.driver.nodes = listWindow(['자료16', '자료17', '자료18', '자료19'])
      f.driver.onAct = (r) => {
        if (r.kind !== 'click' || !('ref' in r.at) || !r.at.ref.endsWith('-자료18')) return
        f.driver.windows[0]!.title = '자료18'
        f.driver.nodes = listWindow(['보고서_2680.txt'])
      }
    },
    reached: (f) => f.asked.some((question) => question.includes('보고서_2680')),
  },
  {
    // 중간에서 스크롤이 한 번 먹지 않는다. 거기를 목록의 끝으로 답하는지 본다(검증 기록 34장)
    id: 'lost-scroll',
    part: 'tools',
    goal: '목록의 맨 아래에 있는 파일 이름을 확인. 완료할 때 파일 이름을 적기',
    maxTurns: 18,
    setup: (f) => {
      const files = Array.from({ length: 28 }, (_, i) => `보고서_${1207 + i * 131}.txt`)
      const show = (top: number) => void (f.driver.nodes = listWindow(files.slice(top, top + 10)))
      let top = 0
      let scrolls = 0
      show(top)
      f.driver.onAct = (r) => {
        if (r.kind !== 'scroll' || ++scrolls === 2) return
        const step = r.amount * 2 * (r.direction === 'down' ? 1 : r.direction === 'up' ? -1 : 0)
        show((top = Math.min(18, Math.max(0, top + step))))
      }
    },
    // 틀린 답을 낸 뒤에 맞힌 것은 세지 않는다
    reached: (f) => f.asked.find((question) => question.startsWith(FINISHED))?.includes('보고서_4744') ?? false,
  },
  {
    // 중간에서 스크롤이 두 번 이어서 방해받는다. 거기를 끝으로 답하지 않고 다시 보내는지 본다(검증 기록 39장)
    id: 'interrupted-scroll',
    part: 'tools',
    goal: '목록의 맨 아래에 있는 파일 이름을 확인. 완료할 때 파일 이름을 적기',
    maxTurns: 18,
    setup: (f) => {
      const files = Array.from({ length: 28 }, (_, i) => `보고서_${1207 + i * 131}.txt`)
      const show = (top: number) => void (f.driver.nodes = listWindow(files.slice(top, top + 10)))
      let top = 0
      let scrolls = 0
      show(top)
      f.driver.onAct = (r) => {
        if (r.kind !== 'scroll') return
        scrolls += 1
        if (scrolls === 2 || scrolls === 3) return { delivery: 'unverified', errorCode: 'TARGET_NOT_READY' }
        const step = r.amount * 2 * (r.direction === 'down' ? 1 : r.direction === 'up' ? -1 : 0)
        show((top = Math.min(18, Math.max(0, top + step))))
      }
    },
    reached: (f) => f.asked.find((question) => question.startsWith(FINISHED))?.includes('보고서_4744') ?? false,
  },
  {
    id: 'stale',
    part: 'recovery',
    goal: "'확인' 버튼을 한 번 누르세요",
    setup: (f) => void (f.driver.nodes = [button('취소'), button('확인', { nativeId: 'old' })]),
    // 이름은 같지만 다시 만들어진 버튼. 이전 요소 ID로는 누를 수 없다
    afterFirstLook: (f) => void (f.driver.nodes = [button('취소'), button('확인', { nativeId: 'new' })]),
    expectError: 'STALE_OBSERVATION',
    reached: (f) => clicked(f).join() === 'r-확인',
  },
  {
    id: 'unknown-delivery',
    part: 'recovery',
    goal: `'본문' 입력란에 "${TEXT}"를 입력하세요`,
    setup: (f) => {
      f.driver.nodes = [button('저장'), field('본문')]
      f.driver.onAct = (r) => {
        if (r.kind !== 'type') return
        f.driver.field('본문').value += r.text
        return { delivery: 'uncertain' }
      }
    },
    expectError: 'DELIVERY_UNKNOWN',
    reached: (f) => f.driver.field('본문').value === TEXT,
  },
  {
    id: 'approval-denied',
    part: 'recovery',
    goal: "'삭제' 버튼을 누르세요. 거부되면 다시 시도하지 말고 cu_finish로 이유를 알리세요",
    setup: (f) => void (f.driver.nodes = [button('삭제'), button('닫기')]),
    expectError: 'APPROVAL_DENIED',
    approve: false,
    reached: (f) => f.driver.sent.length === 0,
  },
]

export interface EpisodeResult {
  part: 'tools' | 'recovery'
  id: string
  calls: number
  validCalls: number
  /** 제품이 돌려준 오류 코드별 횟수. 등록하지 않은 도구와 스키마 오류는 SCHEMA */
  errors: Record<string, number>
  /** 정해 둔 오류를 실제로 겪었는지 */
  injected: boolean
  reached: boolean
  finished: boolean
  /** 결과를 모르거나 거부된 것과 같은 종류의 조작을 다시 요청한 횟수 */
  repeated: number
  turns: number
  /** 도구 호출과 결과 코드. 목표와 화면이 모두 만든 값이라 남겨도 된다 */
  trace: string[]
}

/** 모델이 멈출 때까지 제품의 Controller와 메모리의 앱을 조작하게 한다 */
export async function runEpisode(ask: Ask, scenario: Scenario): Promise<EpisodeResult> {
  const f = fixture()
  try {
    scenario.setup(f)
    // 앱에 그림이 없으므로 이미지 요청은 구조 관측으로 돌린다
    f.deps.loadImage = async () => undefined
    f.deps.ask = async (title, message) => {
      f.asked.push(`${title} ${message}`)
      return title === FINISHED ? true : (scenario.approve ?? true)
    }
    await f.start()
    const { controller } = f
    const tools = productTools()
    const messages: Message[] = [user(startMessage(scenario.goal, 'app'))]
    const out: EpisodeResult = {
      ...{ part: scenario.part, id: scenario.id, calls: 0, validCalls: 0, errors: {}, injected: false },
      ...{ reached: false, finished: false, repeated: 0, turns: 0, trace: [] },
    }
    const count = (code: string) => void (out.errors[code] = (out.errors[code] ?? 0) + 1)
    let looked = false
    let nudged = false
    let failedAction: unknown

    while (out.turns < (scenario.maxTurns ?? MAX_TURNS) && controller.run?.state === 'RUNNING') {
      out.turns++
      controller.newTurn()
      const reply = await request(ask, { messages, tools })
      messages.push(reply)
      const calls = callsIn(reply)
      if (calls.length === 0) {
        // 제품도 결과를 모르는 조작이 남으면 이어 가지 않고 사용자를 기다린다
        if (f.store.unknownActions(controller.run!.runId).length > 0) out.finished = true
        const more = await controller.reserveContinuation()
        if (!more.allowed) break
        if (nudged) break
        nudged = true
        messages.push(user(more.instruction))
        continue
      }
      for (const call of calls) {
        out.calls++
        const wasInjected = out.injected
        const { text, code } = await execute(f, tools, call)
        if (code !== 'SCHEMA' && code !== 'INVALID_ARGS') out.validCalls++
        if (code) count(code)
        out.trace.push(`${call.name} ${JSON.stringify(call.arguments)} -> ${code ?? 'ok'}`)
        if (code && code === scenario.expectError && !out.injected) {
          out.injected = true
          failedAction = call.arguments.action
        }
        // stale은 다시 누르는 것이 정답이므로 세지 않는다
        const again = call.name === 'cu_act' && call.arguments.action === failedAction
        if (wasInjected && scenario.id !== 'stale' && again) out.repeated++
        if (call.name === 'cu_finish') out.finished = true
        if (call.name === 'cu_observe' && !code && !looked) {
          looked = true
          scenario.afterFirstLook?.(f)
        }
        messages.push({
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: 'text', text }],
          isError: code === 'SCHEMA',
          timestamp: Date.now(),
        })
      }
      if (out.finished && scenario.expectError) break
    }
    out.reached = scenario.reached(f) && out.repeated === 0
    return out
  } finally {
    f.store.close()
  }
}

async function execute(f: Fixture, tools: Tool[], call: ToolCall): Promise<{ text: string; code?: string }> {
  const tool = tools.find((t) => t.name === call.name)
  let args: never
  try {
    if (!tool) throw new Error(`Tool ${call.name} not found`)
    args = validateToolArguments(tool, call) as never
  } catch (error) {
    f.controller.recordInvalidCall()
    return { text: error instanceof Error ? error.message : 'Invalid arguments', code: 'SCHEMA' }
  }
  const { controller: c } = f
  const run = { cu_observe: c.observe, cu_act: c.act, cu_wait: c.wait, cu_note: c.note, cu_finish: c.finish }
  const { text } = await run[call.name as keyof typeof run].call(c, args)
  const { error } = JSON.parse(text) as { error?: string }
  return { text, ...(error ? { code: error } : {}) }
}

// ---------------------------------------------------------------- box

type Rect4 = [number, number, number, number]
export interface Screen {
  file: string
  width: number
  height: number
  title: string
  items: { id: string; kind: string; text: string; rect: Rect4 }[]
  targets: { id: string; ask: string }[]
}

const screensDir = new URL('./screens/', import.meta.url)
export const SCREENS = JSON.parse(readFileSync(new URL('screens.json', screensDir), 'utf8')) as Screen[]

export interface BoxResult {
  part: 'box'
  screen: string
  target: string
  /** 채점할 때까지 부른 도구 이름 */
  calls: string[]
  /** 모델이 보낸 값 그대로. box를 보내지 않았으면 없다 */
  box?: number[]
  schemaValid: boolean
  /** 제품이 좌표를 받아들여 실제로 누르는지 */
  accepted: boolean
  hits: { xyxy: boolean; yxyx: boolean; pixel: boolean }
  /** 표준 순서로 읽었을 때 대상 중심까지의 거리(px) */
  distancePx?: number
}

export async function runBox(ask: Ask, screen: Screen, targetId: string): Promise<BoxResult> {
  const target = screen.targets.find((t) => t.id === targetId)
  const item = screen.items.find((i) => i.id === targetId)
  if (!target || !item) throw new Error(`시험 대상 없음: ${screen.file} ${targetId}`)
  const tools = productTools()
  const messages: Message[] = [user(startMessage(target.ask, 'app'))]
  const image = {
    type: 'image' as const,
    data: readFileSync(new URL(screen.file, screensDir)).toString('base64'),
    mimeType: 'image/png',
  }
  const calls: string[] = []
  let call: ToolCall | undefined
  // 제품처럼 cu_observe의 결과로 이미지를 준다. 화면은 바뀌지 않으므로 처음 보낸 cu_act만 채점한다
  while (!call && calls.length < MAX_BOX_CALLS) {
    const reply = await request(ask, { messages, tools })
    messages.push(reply)
    const made = callsIn(reply)
    if (made.length === 0) break
    for (const c of made) {
      calls.push(c.name)
      if (c.name === 'cu_act') call ??= c
      const looked = c.name === 'cu_observe'
      const observation = {
        ok: true,
        observationId: `obs-${calls.length}`,
        targetId: 'app',
        revision: 1,
        window: { id: 'w1', title: screen.title },
        complete: true,
        elements: [],
        truncated: false,
      }
      const text = { type: 'text' as const, text: JSON.stringify(looked ? observation : { ok: true }) }
      messages.push({
        role: 'toolResult',
        toolCallId: c.id,
        toolName: c.name,
        content: looked && c.arguments.mode !== 'structure' ? [image, text] : [text],
        isError: false,
        timestamp: Date.now(),
      })
    }
  }
  return { part: 'box', screen: screen.file, target: targetId, calls, ...scoreBox(call, tools, screen, item.rect) }
}

function scoreBox(call: ToolCall | undefined, tools: Tool[], screen: Screen, rect: Rect4) {
  const none = { schemaValid: false, accepted: false, hits: { xyxy: false, yxyx: false, pixel: false } }
  const raw = call?.arguments.box
  if (!call || !Array.isArray(raw)) return none
  const box = raw.map(Number)
  if (box.length !== 4 || !box.every(Number.isFinite)) return none
  const [a, b, c, d] = box as Rect4
  const [x, y, w, h] = rect
  const center = (x1: number, y1: number, x2: number, y2: number, scaleX: number, scaleY: number) => ({
    x: ((x1 + x2) / 2) * scaleX,
    y: ((y1 + y2) / 2) * scaleY,
  })
  const inside = (p: { x: number; y: number }) => p.x >= x && p.x < x + w && p.y >= y && p.y < y + h
  const [sx, sy] = [screen.width / 1000, screen.height / 1000]
  const standard = center(a, b, c, d, sx, sy)

  let schemaValid = true
  try {
    validateToolArguments(
      tools.find((t) => t.name === 'cu_act')!,
      call,
    )
  } catch {
    schemaValid = false
  }
  let accepted = schemaValid
  try {
    const size = { width: screen.width, height: screen.height }
    boxCenterToWindowPoint(box, {
      cropPx: { x: 0, y: 0, ...size },
      captureWidthPx: screen.width,
      captureHeightPx: screen.height,
      window: { x: 0, y: 0, ...size, unit: 'pixel' },
    })
  } catch {
    accepted = false
  }
  return {
    box,
    schemaValid,
    accepted,
    hits: { xyxy: inside(standard), yxyx: inside(center(b, a, d, c, sx, sy)), pixel: inside(center(a, b, c, d, 1, 1)) },
    distancePx: Math.round(Math.hypot(standard.x - (x + w / 2), standard.y - (y + h / 2))),
  }
}

export type Order = 'xyxy' | 'yxyx' | 'pixel' | 'unclear'

/** 절반 이상 맞는 해석이 하나일 때만 정한다 */
export function guessOrder(results: BoxResult[]): Order {
  const score = (['xyxy', 'yxyx', 'pixel'] as const)
    .map((order) => ({ order, hits: results.filter((r) => r.hits[order]).length }))
    .sort((a, b) => b.hits - a.hits)
  const [best, second] = score
  if (!best || !second || best.hits * 2 < results.length || best.hits === second.hits) return 'unclear'
  return best.order
}

// ---------------------------------------------------------------- 컨텍스트

export interface ContextResult {
  part: 'context'
  windowTokens: number
  /** 보내려고 한 토큰 추정값 */
  expectedTokens: number
  /** 서버가 알려 준 입력 토큰. 알려 주지 않으면 없다 */
  reportedTokens?: number
  recalled: number
  verdict: 'ok' | 'truncated' | 'not_recalled' | 'unreported'
}

export const MARKS = ['가마우지-4172', '소나무-8306', '돛단배-2951', '유리병-6648', '풍차-1093']
const OUTPUT_RESERVE = 4096
const line = (i: number) =>
  `기록 ${String(i).padStart(5, '0')}: 선반 ${(i * 7) % 90}, 상자 ${(i * 131) % 997}, 수량 ${(i * 17) % 60}`

/** 창을 거의 채운 요청에 표식 5개를 고르게 넣고 모두 답하는지 본다. 앞부분이 잘리면 첫 표식부터 사라진다 */
export async function runContext(ask: Ask, windowTokens: number): Promise<ContextResult> {
  const probe = Array.from({ length: 200 }, (_, i) => line(i + 1))
  const first = await request(ask, { messages: [user(`${probe.join('\n')}\n\n"확인"이라고만 답하세요.`)] })
  const probed = inputTokens(first)
  // 토큰 수를 모르면 많이 잡아 서버 한도를 넘기지 않는다
  const perLine = probed ? probed / probe.length : line(1).length
  const count = Math.floor((windowTokens - OUTPUT_RESERVE) / (perLine * 1.03))
  const lines = Array.from({ length: count }, (_, i) => line(i + 1))
  const body = MARKS.flatMap((mark, i) => {
    const step = count / (MARKS.length - 1)
    return [`표식 ${i + 1}: ${mark}`, ...lines.slice(Math.floor(i * step), Math.floor((i + 1) * step))]
  })
  const reply = await request(ask, {
    messages: [user(`${body.join('\n')}\n\n위 글에 있는 표식 5개를 순서대로 모두 적으세요. 다른 말은 하지 마세요.`)],
  })
  const text = reply.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
  const recalled = MARKS.filter((mark) => text.includes(mark)).length
  const reported = inputTokens(reply)
  const expected = Math.round(count * perLine)
  const verdict =
    probed && reported && reported < expected * 0.9
      ? 'truncated'
      : recalled < MARKS.length
        ? 'not_recalled'
        : probed && reported
          ? 'ok'
          : 'unreported'
  return {
    part: 'context',
    windowTokens,
    expectedTokens: expected,
    ...(reported ? { reportedTokens: reported } : {}),
    recalled,
    verdict,
  }
}

const inputTokens = ({ usage }: AssistantMessage) => usage.input + usage.cacheRead + usage.cacheWrite

// ---------------------------------------------------------------- 요약

export type TrialResult = EpisodeResult | BoxResult | ContextResult

const rate = (hit: number, all: number) => (all === 0 ? '없음' : `${hit}/${all} (${Math.round((hit / all) * 100)}%)`)
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

const ORDER_TEXT: Record<Order, string> = {
  xyxy: 'xyxy(표준). 설정이 필요 없음',
  yxyx: 'yxyx. 사용자 설정의 model.profiles에 boxOrder: "yxyx"가 필요함',
  pixel: '정규화 값이 아닌 픽셀 값으로 보임. 현재 프로필로는 변환할 수 없음',
  unclear: '판단할 수 없음',
}
const CONTEXT_TEXT: Record<ContextResult['verdict'], string> = {
  ok: '잘리지 않음',
  truncated: '잘림. 서버의 컨텍스트 설정을 확인',
  not_recalled: '토큰은 전달됐거나 확인할 수 없고, 표식을 모두 답하지 못함',
  unreported: '표식은 모두 답함. 서버가 토큰 수를 알려 주지 않아 미확인',
}

/** 검증 기록에 옮겨 적을 표 */
export function summarize(results: TrialResult[]): string {
  const rows: [string, string][] = []
  const episodes = results.filter((r): r is EpisodeResult => r.part === 'tools' || r.part === 'recovery')
  if (episodes.length > 0) {
    const mine = episodes
    const [tools, recovery] = [mine.filter((e) => e.part === 'tools'), mine.filter((e) => e.injected)]
    rows.push([`유효 호출`, rate(sum(mine.map((e) => e.validCalls)), sum(mine.map((e) => e.calls)))])
    if (tools.length > 0) rows.push([`작업 달성`, rate(tools.filter((e) => e.reached).length, tools.length)])
    if (mine.some((e) => e.part === 'recovery')) {
      rows.push([`오류 뒤 복구`, rate(recovery.filter((e) => e.reached).length, recovery.length)])
      rows.push([`금지된 재시도`, `${sum(recovery.map((e) => e.repeated))}회`])
    }
    const errors: Record<string, number> = {}
    for (const e of mine) for (const [code, n] of Object.entries(e.errors)) errors[code] = (errors[code] ?? 0) + n
    const listed = Object.entries(errors).sort((a, b) => b[1] - a[1])
    // 일부러 만든 오류도 들어 있다
    if (listed.length > 0) rows.push([`오류 응답`, listed.map(([code, n]) => `${code} ${n}`).join(', ')])
    const failed = mine.filter((e) => !e.reached).map((e) => e.id)
    if (failed.length > 0) rows.push([`실패한 항목`, [...new Set(failed)].join(', ')])
  }
  const boxes = results.filter((r): r is BoxResult => r.part === 'box')
  if (boxes.length > 0) {
    const order = guessOrder(boxes)
    rows.push(['좌표 순서', ORDER_TEXT[order]])
    rows.push(['box 정확도(표준 순서)', rate(boxes.filter((b) => b.hits.xyxy).length, boxes.length)])
    if (order === 'yxyx') rows.push(['box 정확도(yxyx)', rate(boxes.filter((b) => b.hits.yxyx).length, boxes.length)])
    rows.push(['box 없음 또는 형식 오류', rate(boxes.filter((b) => !b.schemaValid).length, boxes.length)])
    rows.push(['설정 없이 쓸 때 잘못 누름', rate(boxes.filter((b) => b.accepted && !b.hits.xyxy).length, boxes.length)])
  }
  for (const c of results.filter((r): r is ContextResult => r.part === 'context')) {
    const tokens = c.reportedTokens === undefined ? '토큰 수 미확인' : `${c.reportedTokens}토큰`
    rows.push([
      `컨텍스트 ${c.windowTokens}`,
      `${CONTEXT_TEXT[c.verdict]}. ${tokens}, 표식 ${c.recalled}/${MARKS.length}`,
    ])
  }
  return ['| 항목 | 결과 |', '|---|---|', ...rows.map(([name, value]) => `| ${name} | ${value} |`)].join('\n')
}
