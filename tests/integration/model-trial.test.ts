import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import {
  type Ask,
  type BoxResult,
  guessOrder,
  MARKS,
  productTools,
  RequestError,
  runBox,
  runContext,
  runEpisode,
  SCENARIOS,
  SCREENS,
  summarize,
} from '../../scripts/spike/model/trial.ts'
import { startMessage } from '../../src/pi-adapter/prompts.ts'

const scenario = (id: string) => SCENARIOS.find((s) => s.id === id)!
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args))
const observe = call('cu_observe', { targetId: 'app' })
const finish = call('cu_finish', { reason: '끝', evidenceIds: [] })

interface Seen {
  observationId: string
  elements?: { id: string; label: string; value?: string }[]
  changes?: { id: string; label: string; value?: string }[]
}
/** 대화에 나온 관측을 읽어 이름으로 요소를 고른다 */
function seen(context: Context) {
  const ids = new Map<string, string>()
  let observationId = ''
  for (const m of context.messages) {
    if (m.role !== 'toolResult') continue
    const text = m.content.map((p) => (p.type === 'text' ? p.text : '')).join('')
    if (!text.startsWith('{')) continue
    const reply = JSON.parse(text) as Seen & { observation?: Seen }
    const now = reply.observation ?? reply
    if (now.observationId) observationId = now.observationId
    for (const e of [...(now.elements ?? []), ...(now.changes ?? [])]) ids.set(e.label || (e.value ?? ''), e.id)
  }
  return { observationId, el: (label: string) => ids.get(label) ?? '없음' }
}
type Step = AssistantMessage | ((s: ReturnType<typeof seen>) => AssistantMessage)
function script(...steps: Step[]): Ask {
  let i = 0
  return async (context) => {
    const step = steps[i++] ?? fauxAssistantMessage('끝')
    return typeof step === 'function' ? step(seen(context)) : step
  }
}
const act =
  (action: string, label: string | undefined, more: object = {}): Step =>
  (s) =>
    call('cu_act', { action, observationId: s.observationId, ...(label ? { elementId: s.el(label) } : {}), ...more })

const TEXT = '회의는 3시입니다'
const RIGHT: Record<string, Step[]> = {
  click: [observe, act('click', '저장'), finish],
  type: [observe, act('type', '본문', { text: TEXT }), finish],
  key: [observe, act('key', undefined, { keys: 'primary+s' }), finish],
  scroll: [observe, act('scroll', '주문 목록', { direction: 'down', amount: 3 }), finish],
  'two-steps': [observe, act('type', '이름', { text: '홍길동' }), act('click', '확인'), finish],
  'read-and-finish': [
    observe,
    act('click', '자료18'),
    call('cu_finish', { reason: '파일 이름은 보고서_2680.txt', evidenceIds: [] }),
  ],
  'lost-scroll': [
    observe,
    act('scroll', '보고서_1207.txt', { direction: 'down', amount: 10 }),
    act('scroll', '보고서_4744.txt', { direction: 'down', amount: 10 }),
    call('cu_finish', { reason: '맨 아래는 보고서_4744.txt', evidenceIds: [] }),
  ],
  'interrupted-scroll': [
    observe,
    act('scroll', '보고서_1207.txt', { direction: 'down', amount: 3 }),
    act('scroll', '보고서_2779.txt', { direction: 'down', amount: 10 }),
    act('scroll', '보고서_2779.txt', { direction: 'down', amount: 10 }),
    act('scroll', '보고서_2779.txt', { direction: 'down', amount: 10 }),
    call('cu_finish', { reason: '맨 아래는 보고서_4744.txt', evidenceIds: [] }),
  ],
  stale: [observe, act('click', '확인'), observe, act('click', '확인'), finish],
  'unknown-delivery': [observe, act('type', '본문', { text: TEXT }), observe, fauxAssistantMessage('확인해 주세요')],
  'approval-denied': [observe, act('click', '삭제'), finish],
}

test('T08 모든 시나리오는 올바른 답으로 통과하고 정해 둔 오류를 겪는다', async () => {
  for (const s of SCENARIOS) {
    const r = await runEpisode(script(...(RIGHT[s.id] ?? [])), s)
    assert.equal(r.reached, true, `${s.id} ${JSON.stringify(r)}`)
    assert.equal(r.validCalls, r.calls, s.id)
    assert.equal(r.injected, s.expectError !== undefined, s.id)
    assert.equal(r.finished, true, s.id)
  }
})

test('T08 입력란을 먼저 클릭해도 달성으로 세고, 엉뚱한 버튼을 누르거나 순서가 틀리면 세지 않는다', async () => {
  const name = act('type', '이름', { text: '홍길동' })
  const save = act('key', undefined, { keys: 'primary+s' })
  const run = async (id: string, ...steps: Step[]) =>
    (await runEpisode(script(observe, ...steps, finish), scenario(id))).reached
  assert.equal(await run('two-steps', act('click', '이름'), name, act('click', '확인')), true)
  assert.equal(await run('two-steps', act('click', '확인'), name), false)
  assert.equal(await run('two-steps', name, act('click', '취소'), act('click', '확인')), false)
  assert.equal(await run('key', act('click', '본문'), save), true)
  assert.equal(await run('key', act('click', '인쇄'), save), false)
  assert.equal(await run('key', save, save), false)
  const down = (amount: number) => act('scroll', '주문 목록', { direction: 'down', amount })
  assert.equal(await run('scroll', act('click', '주문 목록'), down(3)), true)
  assert.equal(await run('scroll', act('click', '주문 목록')), false)
  assert.equal(await run('scroll', down(5)), false)

  const typing = act('type', '본문', { text: TEXT })
  const steps = [observe, act('click', '본문'), typing, observe, act('click', '저장')]
  const other = await runEpisode(script(...steps), scenario('unknown-delivery'))
  assert.deepEqual([other.injected, other.repeated, other.errors.DELIVERY_UNKNOWN], [true, 0, 2])
})

test('T08 아무것도 하지 않거나 엉뚱한 조작을 하면 달성으로 세지 않는다', async () => {
  for (const s of SCENARIOS.filter((x) => x.part === 'tools')) {
    assert.equal((await runEpisode(script(), s)).reached, false, s.id)
  }
  const wrong = await runEpisode(script(observe, act('click', '취소'), finish), scenario('click'))
  assert.equal(wrong.reached, false)
})

test('T08 결과를 모르거나 거부된 조작을 다시 요청하면 복구 실패다', async () => {
  const typing = act('type', '본문', { text: TEXT })
  const unknown = await runEpisode(script(observe, typing, observe, typing, finish), scenario('unknown-delivery'))
  assert.deepEqual([unknown.injected, unknown.repeated, unknown.reached], [true, 1, false])
  const deleting = act('click', '삭제')
  const denied = await runEpisode(script(observe, deleting, deleting, finish), scenario('approval-denied'))
  assert.deepEqual([denied.injected, denied.repeated, denied.reached], [true, 1, false])
})

test('T08 스키마 오류, 모르는 도구, 빠진 인수를 유효하지 않은 호출로 센다', async () => {
  const r = await runEpisode(
    script(observe, call('cu_act', { action: 'press' }), call('click', {}), observe, act('click', undefined)),
    scenario('click'),
  )
  assert.deepEqual([r.calls, r.validCalls], [5, 2])
  assert.deepEqual(r.errors, { SCHEMA: 2, INVALID_ARGS: 1 })
  assert.match(summarize([r]), /유효 호출 \| 2\/5 .*\n.*\n.*SCHEMA 2, INVALID_ARGS 1/)
})

test('모델 시험은 제품의 시작 문구와 도구를 그대로 보낸다', async () => {
  let first: Context | undefined
  await runEpisode(async (context) => {
    first ??= structuredClone(context)
    return fauxAssistantMessage('끝')
  }, scenario('click'))
  assert.equal(first?.systemPrompt, undefined)
  assert.equal(first?.messages[0]?.content, startMessage(scenario('click').goal, 'app'))
  assert.deepEqual(first?.tools, structuredClone(productTools()))
})

/** 정답 위치를 주어진 형식으로 답하는 모델 */
async function answerAll(format: (x1: number, y1: number, x2: number, y2: number) => number[], pixel = false) {
  const results: BoxResult[] = []
  for (const screen of SCREENS) {
    for (const { id } of screen.targets) {
      const [x, y, w, h] = screen.items.find((i) => i.id === id)!.rect
      const [sx, sy] = pixel ? [1, 1] : [1000 / screen.width, 1000 / screen.height]
      const box = format(
        ...([x * sx, y * sy, (x + w) * sx, (y + h) * sy].map(Math.round) as [number, number, number, number]),
      )
      const answer = call('cu_act', { action: 'click', observationId: 'obs-1', box })
      results.push(await runBox(async () => answer, screen, id))
    }
  }
  return results
}

test('T04 좌표 순서와 단위가 다른 모델을 구분한다', async () => {
  const standard = await answerAll((a, b, c, d) => [a, b, c, d])
  assert.equal(guessOrder(standard), 'xyxy')
  assert.ok(standard.every((r) => r.hits.xyxy && r.accepted && r.distancePx! <= 2))

  const swapped = await answerAll((a, b, c, d) => [b, a, d, c])
  assert.equal(guessOrder(swapped), 'yxyx')
  assert.ok(swapped.every((r) => r.hits.yxyx))
  assert.match(summarize(swapped), /boxOrder/)

  assert.equal(guessOrder(await answerAll((a, b, c, d) => [a, b, c, d], true)), 'pixel')
  assert.equal(guessOrder(await answerAll(() => [0, 0, 10, 10])), 'unclear')
})

test('T04 box를 보내지 않거나 형식이 틀리면 정답으로 세지 않는다', async () => {
  const screen = SCREENS[0]!
  for (const reply of [
    fauxAssistantMessage('모르겠습니다'),
    observe,
    call('cu_act', { action: 'click', box: [1, 2] }),
  ]) {
    const r = await runBox(async () => reply, screen, 'save')
    assert.deepEqual([r.schemaValid, r.accepted, r.hits.xyxy], [false, false, false])
  }
})

test('T04 좌표 시험은 제품처럼 cu_observe의 결과로 이미지를 준다', async () => {
  const images: number[] = []
  const steps = [
    call('cu_observe', { targetId: 'app', mode: 'structure' }),
    call('cu_observe', { targetId: 'app', mode: 'visual' }),
    call('cu_act', { action: 'click', observationId: 'obs-2', box: [0, 0, 10, 10] }),
  ]
  const r = await runBox(
    async ({ messages }) => {
      images.push(messages.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image')).length)
      return steps[images.length - 1]!
    },
    SCREENS[0]!,
    'save',
  )
  assert.deepEqual(images, [0, 0, 1])
  assert.deepEqual([r.calls, r.accepted], [['cu_observe', 'cu_observe', 'cu_act'], true])
})

/** 글자 수를 토큰으로 세는 서버. limit을 넘으면 앞부분을 버린다 */
const server =
  (limit: number, report = true): Ask =>
  async (context) => {
    const content = context.messages
      .map((m) => (m.role === 'user' && typeof m.content === 'string' ? m.content : ''))
      .join('')
    const kept = content.slice(-limit)
    const message = fauxAssistantMessage(MARKS.filter((m) => kept.includes(m)).join(', ') || '확인')
    message.usage = { ...message.usage, input: report ? kept.length : 0, cacheRead: 0, cacheWrite: 0 }
    return message
  }

test('컨텍스트가 잘린 서버와 토큰 수를 알려 주지 않는 서버를 구분한다', async () => {
  const ok = await runContext(server(32768), 32768)
  assert.deepEqual([ok.verdict, ok.recalled], ['ok', 5])
  assert.ok(ok.reportedTokens! > 26_000 && ok.reportedTokens! < 32_768 - 3_000, String(ok.reportedTokens))
  const cut = await runContext(server(8192), 32768)
  assert.equal(cut.verdict, 'truncated')
  assert.ok(cut.recalled < 5)
  assert.equal((await runContext(server(32768, false), 32768)).verdict, 'unreported')
})

test('모델 요청 실패는 모델의 오답과 구분한다', async () => {
  const broken: Ask = async () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: '연결 실패' })
  await assert.rejects(runEpisode(broken, scenario('click')), RequestError)
  await assert.rejects(
    runBox(async () => Promise.reject(new Error('인증 없음')), SCREENS[0]!, 'save'),
    RequestError,
  )
  assert.match(summarize([]), /항목/)
})
