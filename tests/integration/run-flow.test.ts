import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { KeepAwake } from '../../src/adapters/power.ts'
import { CuError } from '../../src/core/errors.ts'
import { assemble } from '../../src/extension.ts'
import type { Session } from '../../src/pi-adapter/session.ts'
import { TOOL_NAMES } from '../../src/pi-adapter/tools.ts'
import { MockDriver } from '../fixtures/mock-driver.ts'
import { startPi } from './pi-harness.ts'

interface Seen {
  observationId: string
  elements: { id: string; label: string }[]
}

/** 마지막 관측에서 이름으로 요소를 골라 누르는 모의 모델 응답 */
const observe = () => fauxAssistantMessage(fauxToolCall('cu_observe', { targetId: 'app' }))
const finish = () => fauxAssistantMessage(fauxToolCall('cu_finish', { reason: '저장함', evidenceIds: [] }))
const press =
  (label: string): FauxResponseStep =>
  (context) => {
    const texts = context.messages.flatMap((m) => (m.role === 'toolResult' ? m.content : []))
    const last = texts.flatMap((c) => (c.type === 'text' && c.text.includes('"elements"') ? [c.text] : [])).at(-1)
    const seen = JSON.parse(last ?? '{}') as Seen
    const elementId = seen.elements.find((e) => e.label === label)?.id ?? '없음'
    return fauxAssistantMessage(
      fauxToolCall('cu_act', { action: 'click', observationId: seen.observationId, elementId }),
    )
  }

async function setup(
  t: TestContext,
  responses: FauxResponseStep[],
  more: {
    appDir?: string
    confirm?: (title: string) => boolean | Promise<boolean>
    tokensPerSecond?: number
    settings?: object
    keepAwake?: KeepAwake
    run?: object
    config?: object
    heartbeatMs?: number
    select?: (title: string, options: string[]) => string | undefined
    doneWhen?: string
  } = {},
) {
  const appDir = more.appDir ?? mkdtempSync(join(tmpdir(), 'omni 앱 '))
  const config = {
    targets: [{ id: 'app', kind: 'desktop', app: {} }],
    storage: { minFreeBytes: 1 },
    ...(more.run ? { run: more.run } : {}),
    ...more.config,
  }
  writeFileSync(join(appDir, 'config.json'), JSON.stringify(config))
  const driver = new MockDriver()
  /** 제어 중 표시와 입력의 순서 */
  const marks: string[] = []
  const indicator = {
    show: async (windowId: string) => void marks.push(`show ${windowId}`),
    point: async () => void marks.push('point'),
    hide: async () => void marks.push('hide'),
  }
  driver.onAct = () => void marks.push('act')
  driver.onRaise = async () => void marks.push('raise')
  const asked: string[] = []
  const notes: string[] = []
  let session: Session | undefined
  const pi = await startPi({
    responses,
    ...(more.tokensPerSecond ? { tokensPerSecond: more.tokensPerSecond } : {}),
    ...(more.settings ? { settings: more.settings } : {}),
    extension: (api) => {
      session = assemble(api, {
        appDir,
        driver,
        indicator,
        ...(more.keepAwake ? { keepAwake: more.keepAwake } : {}),
        ...(more.heartbeatMs ? { heartbeatMs: more.heartbeatMs } : {}),
      })
    },
    ui: {
      confirm: async (title) => {
        asked.push(title)
        return more.confirm?.(title) ?? !title.includes('마우스')
      },
      select: async (title, options) => (more.select ? more.select(title, options) : options[0]),
      input: async () => more.doneWhen,
      notify: (message) => void notes.push(message),
      setStatus: () => {},
    },
  })
  t.after(async () => {
    await pi.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    pi.dispose()
    if (!more.appDir) rmSync(appDir, { recursive: true, force: true, maxRetries: 5 })
    assert.deepEqual(pi.runtimeErrors, [])
  })
  assert.deepEqual(pi.loadErrors, [])
  assert.ok(session)
  /** 실행을 시작하는 명령은 모델 응답을 기다리지 않고 돌아오므로 최종 정지까지 기다린다 */
  const command = async (text: string) => {
    const settled = new Promise<void>((resolve) => {
      const off = pi.session.subscribe((event) => {
        if (event.type !== 'agent_settled') return
        off()
        resolve()
      })
    })
    await pi.session.prompt(text)
    await settled
  }
  return { ...pi, appDir, driver, asked, notes, cu: session, command, marks }
}

test('/cu-start부터 관측, 조작, 사용자 확인까지 실제 Pi에서 끝난다', async (t) => {
  const f = await setup(t, [observe(), press('저장'), finish(), fauxAssistantMessage('끝')])
  const before = f.session.getActiveToolNames()
  await f.command('/cu-start 메모를 저장')
  assert.equal(f.driver.sent.length, 1)
  assert.equal(f.driver.sent[0]?.options.physicalInput, false)
  assert.equal(f.cu.controller?.run?.state, 'COMPLETED')
  assert.deepEqual(f.asked, [
    'Computer Use를 시작할까요?',
    '실제 마우스와 키보드 사용도 허용할까요?',
    '작업이 끝났나요?',
  ])
  assert.equal(f.faux.state.callCount, 4)
  assert.deepEqual(f.session.getActiveToolNames(), before)
})

test('완료 조건이 창에 보이면 묻지 않고 끝내고 보이지 않으면 이어 가게 한다', async (t) => {
  let told = ''
  let early = ''
  const f = await setup(
    t,
    [
      (context) => {
        told = JSON.stringify(context.messages)
        return observe()
      },
      finish(),
      (context) => {
        early = JSON.stringify(context.messages.at(-1))
        return (press('저장') as (c: typeof context) => ReturnType<typeof observe>)(context)
      },
      finish(),
      fauxAssistantMessage('끝'),
    ],
    { doneWhen: '메모*' },
  )
  f.driver.onAct = () => void (f.driver.windows[0]!.title += '*')
  await f.command('/cu-start 메모를 저장')
  assert.match(told, /only when the window shows this text[^]*메모\*/)
  assert.match(early, /does not show/)
  assert.equal(f.cu.controller?.run?.state, 'COMPLETED')
  assert.equal(f.driver.sent.length, 1)
  assert.ok(!f.asked.includes('작업이 끝났나요?'))
})

test('이미 보이는 글자는 완료 조건으로 쓰지 않고 사용자에게 알린다', async (t) => {
  const f = await setup(t, [observe(), finish(), fauxAssistantMessage('끝')], { doneWhen: '메모' })
  await f.command('/cu-start 메모를 저장')
  assert.match(f.notes.join(), /이미 창에 보여 완료 조건으로 쓰지 않습니다/)
  assert.ok(f.asked.includes('작업이 끝났나요?'))
})

test('모델의 답이 제한 시간 안에 끝나지 않으면 요청을 중단하고 실행을 멈춘다', async (t) => {
  const f = await setup(
    t,
    [async () => new Promise((resolve) => setTimeout(() => resolve(fauxAssistantMessage('늦은 답')), 1500))],
    { heartbeatMs: 20 },
  )
  const now = Date.now
  t.after(() => void (Date.now = now))
  const settled = f.command('/cu-start 메모를 저장')
  while (f.faux.state.callCount === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  // 실제로 기다리지 않는다. 한 번에 크게 건너뛰면 절전으로 보므로 나눠서 옮긴다
  for (let ahead = 25_000; ahead <= 625_000; ahead += 25_000) {
    Date.now = () => now() + ahead
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  await settled
  const run = f.cu.controller?.run
  assert.deepEqual([run?.state, run?.stateReason], ['PAUSED', 'model_timeout'])
  assert.equal(f.notes.filter((n) => n.includes('초째 끝나지 않았습니다')).length, 1)
  assert.equal(f.notes.filter((n) => n.includes('모델의 답이 너무 오래 끝나지 않아')).length, 1)
})

test('T07 앱을 읽을 권한이 없으면 조작 없이 멈추고 이유를 사용자에게 알린다', async (t) => {
  const f = await setup(t, [observe(), fauxAssistantMessage('권한이 없어 멈춥니다')])
  f.driver.getTree = async () => Promise.reject(new CuError('ACCESS_DENIED'))
  await f.command('/cu-start 메모를 저장')
  const run = f.cu.controller?.run
  assert.deepEqual([run?.state, run?.stateReason, f.driver.sent.length], ['PAUSED', 'ACCESS_DENIED', 0])
  assert.equal(f.notes.filter((n) => n.includes('실행을 멈췄습니다. 앱을 읽거나 조작할 권한이 없습니다.')).length, 1)
  await f.session.prompt('/cu-status')
  assert.match(f.notes.at(-1) ?? '', /PAUSED \(ACCESS_DENIED\)[^]*권한이 없습니다/)
})

test('T10 모델이 중간에 멈추면 남은 목표를 넣어 이어 가고 완료 뒤에는 요청하지 않는다', async (t) => {
  let resumed = ''
  const f = await setup(t, [
    observe(),
    fauxAssistantMessage('잠깐 멈춤'),
    (context) => {
      resumed = JSON.stringify(context.messages.at(-1))
      return finish()
    },
    fauxAssistantMessage('끝'),
    fauxAssistantMessage('호출되면 안 됨'),
  ])
  await f.command('/cu-start 메모를 저장')
  assert.match(resumed, /메모를 저장/)
  assert.equal(f.cu.controller?.run?.state, 'COMPLETED')
  assert.equal(f.faux.getPendingResponseCount(), 1)
})

test('T10 진척 없이 계속 멈추면 3번만 이어 가고 PAUSED가 된다', async (t) => {
  const f = await setup(
    t,
    Array.from({ length: 9 }, () => fauxAssistantMessage('모르겠음')),
  )
  await f.command('/cu-start 메모를 저장')
  assert.equal(f.faux.state.callCount, 4)
  const run = f.cu.controller?.run
  assert.deepEqual([run?.state, run?.stateReason], ['PAUSED', 'no_progress'])
  assert.deepEqual(f.session.getActiveToolNames(), [...TOOL_NAMES], '멈춘 동안 다른 도구를 열지 않는다')
})

test('T11 응답 중 /cu-stop을 쓰면 끝나고 도구 구성이 돌아온다', async (t) => {
  const f = await setup(t, [fauxAssistantMessage('긴 답변 '.repeat(300)), observe()], { tokensPerSecond: 20 })
  const before = f.session.getActiveToolNames()
  const streaming = new Promise<void>((resolve) => {
    f.session.subscribe((event) => event.type === 'message_update' && resolve())
  })
  const run = f.command('/cu-start 메모를 저장')
  await streaming
  await f.session.prompt('/cu-stop')
  await run
  await f.session.waitForIdle()
  assert.equal(f.cu.controller?.run?.state, 'CANCELLED')
  assert.equal(f.faux.state.callCount, 1)
  assert.equal(f.driver.sent.length, 0)
  assert.deepEqual(f.session.getActiveToolNames(), before)
})

test('T15 Pi가 끊긴 직후에는 기다리라고 알리고 lease가 끝난 뒤 이어 간다', async (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'omni 끊김 '))
  const stops = Array.from({ length: 4 }, () => fauxAssistantMessage('멈춤'))
  const first = await setup(t, stops, { appDir })
  await first.command('/cu-start 메모를 저장')
  const runId = first.cu.controller!.run!.runId
  const db = new DatabaseSync(join(appDir, 'state.db'))
  // 강제로 끝난 Pi가 남긴 상태
  db.prepare("UPDATE runs SET state = 'RUNNING' WHERE run_id = ?").run(runId)
  db.prepare('UPDATE input_lease SET holder_run_id = ?, expires_at = ?').run(runId, Date.now() + 30_000)

  const second = await setup(t, [observe(), press('저장'), finish(), fauxAssistantMessage('끝')], { appDir })
  t.after(() => rmSync(appDir, { recursive: true, force: true, maxRetries: 5 }))
  assert.match(second.notes.join(), new RegExp(`방금 끊긴 실행[^]*30초 뒤[^]*${runId}`))
  await second.session.prompt(`/cu-resume ${runId}`)
  assert.match(second.notes.at(-1) ?? '', /30초 뒤/)
  assert.deepEqual([second.faux.state.callCount, second.asked], [0, []])

  db.exec('UPDATE input_lease SET expires_at = 0')
  db.close()
  await second.command(`/cu-resume ${runId}`)
  assert.equal(second.cu.controller?.run?.state, 'COMPLETED')
})

test('T16 조작 한도에 도달하면 모델을 멈추고 다른 도구를 열지 않으며 부분 결과를 알린다', async (t) => {
  const shell = fauxAssistantMessage(fauxToolCall('bash', { command: 'echo 1' }))
  const again: FauxResponseStep = (context) => {
    const observationId =
      JSON.stringify(context.messages)
        .match(/obs-[0-9a-f]+/g)
        ?.at(-1) ?? ''
    return fauxAssistantMessage(fauxToolCall('cu_act', { action: 'click', observationId, elementId: 'e1' }))
  }
  const f = await setup(t, [observe(), press('저장'), observe(), again, shell, shell], { run: { maxActions: 1 } })
  const before = f.session.getActiveToolNames()
  const used: string[] = []
  f.session.subscribe((event) => event.type === 'tool_execution_start' && used.push(event.toolName))
  await f.command('/cu-start 메모를 저장')
  assert.deepEqual([f.cu.controller?.run?.state, f.driver.sent.length], ['DEADLINE', 1])
  assert.ok(!used.includes('bash'))
  assert.match(f.notes.at(-1) ?? '', /조작 수 한도에 도달[^]*메모를 저장[^]*조작 1\/1/)
  assert.deepEqual(f.session.getActiveToolNames(), before)
})

test('T14 완료한 뒤에도 Pi가 멈추기 전에는 다른 도구를 막는다', async (t) => {
  let seen = ''
  const f = await setup(t, [
    observe(),
    press('저장'),
    finish(),
    fauxAssistantMessage(fauxToolCall('bash', { command: 'echo omni-escaped' })),
    (context) => {
      seen = JSON.stringify(context.messages.at(-1))
      return fauxAssistantMessage('끝')
    },
  ])
  const before = f.session.getActiveToolNames()
  await f.command('/cu-start 메모를 저장')
  assert.equal(f.cu.controller?.run?.state, 'COMPLETED')
  assert.match(seen, /bash/)
  assert.doesNotMatch(seen, /"text":"omni-escaped/)
  assert.deepEqual(f.session.getActiveToolNames(), before)
  assert.ok(before.includes('bash'), '막지 않으면 실행되는 조건인지 확인')
})

test('T15 Pi를 다시 시작하면 자동으로 이어 가지 않고 /cu-resume으로만 이어 간다', async (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'omni 재개 '))
  const first = await setup(
    t,
    Array.from({ length: 4 }, () => fauxAssistantMessage('멈춤')),
    { appDir },
  )
  await first.command('/cu-start 메모를 저장')
  const runId = first.cu.controller!.run!.runId

  const second = await setup(t, [observe(), press('저장'), finish(), fauxAssistantMessage('끝')], { appDir })
  // after는 등록한 순서로 실행된다. Windows에서는 두 세션이 DB를 닫은 뒤에만 지울 수 있다
  t.after(() => rmSync(appDir, { recursive: true, force: true, maxRetries: 5 }))
  assert.match(second.notes.join(), new RegExp(runId))
  assert.equal(second.faux.state.callCount, 0)
  await second.command(`/cu-resume ${runId}`)
  assert.equal(second.cu.controller?.run?.state, 'COMPLETED')
  assert.equal(second.driver.sent.length, 1)
})

test('T15 Pi를 다시 켜고 재개하면 메모하지 못한 조작을 모델에 알린다', async (t) => {
  const appDir = mkdtempSync(join(tmpdir(), 'omni 재개 '))
  const stops = Array.from({ length: 6 }, () => fauxAssistantMessage('멈춤'))
  const first = await setup(t, [observe(), press('저장'), ...stops], { appDir })
  await first.command('/cu-start "저장"을 한 번 누르기')
  const run = first.cu.controller!.run!
  assert.deepEqual([run.state, first.driver.sent.length], ['PAUSED', 1])

  let told = ''
  const look: FauxResponseStep = (context) => {
    told = context.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join()
    return finish()
  }
  const second = await setup(t, [look, fauxAssistantMessage('끝')], { appDir })
  t.after(() => rmSync(appDir, { recursive: true, force: true, maxRetries: 5 }))
  await second.command(`/cu-resume ${run.runId}`)
  assert.match(told, /These actions were already sent to the app:[^]*Do not repeat them/)
  assert.match(told, /- click on button/)
  assert.equal(second.driver.sent.length, 0)
})

test('사용자가 시작을 거부하면 실행을 만들지 않는다', async (t) => {
  const f = await setup(t, [observe()], { confirm: () => false })
  await f.session.prompt('/cu-start 메모를 저장')
  assert.equal(f.cu.isActive(), false)
  assert.equal(f.faux.state.callCount, 0)
})

test('T28 이미지는 최신 1장만 모델에 보낸다', async (t) => {
  const images: number[] = []
  const visual = (): FauxResponseStep => (context) => {
    images.push(JSON.stringify(context.messages).split('"type":"image"').length - 1)
    return fauxAssistantMessage(fauxToolCall('cu_observe', { targetId: 'app', mode: 'visual' }))
  }
  const f = await setup(t, [visual(), visual(), visual(), visual(), finish(), fauxAssistantMessage('끝')])
  f.driver.capture = async (windowId) => {
    const path = join(f.appDir, `cap-${images.length}.png`)
    writeFileSync(path, ONE_PIXEL)
    return { windowId, path, widthPx: 1, heightPx: 1, windowBounds: f.driver.windows[0]!.bounds }
  }
  await f.command('/cu-start 화면 확인')
  assert.deepEqual(images, [0, 1, 1, 1])
})

test('T09 Compact 뒤에는 새 요청 없이 다음 요청에 목표와 단계를 넣는다', async (t) => {
  let after = ''
  const f = await setup(
    t,
    [
      fauxAssistantMessage(fauxToolCall('cu_note', { done: '메모 열기', next: '저장 누르기' })),
      ...Array.from({ length: 4 }, () => fauxAssistantMessage('멈춤')),
      // Pi는 이전 대화와 진행 중인 턴을 따로 요약한다
      fauxAssistantMessage('요약'),
      fauxAssistantMessage('요약'),
      (context) => {
        after = JSON.stringify(context.messages.at(-1))
        return finish()
      },
      fauxAssistantMessage('끝'),
    ],
    { settings: { compaction: { enabled: false, keepRecentTokens: 1 } } },
  )
  await f.command('/cu-start 메모를 저장')
  const calls = f.faux.state.callCount
  await f.session.compact()
  assert.equal(f.faux.state.callCount - calls, 2)
  assert.equal(after, '', '요약 말고 다른 요청을 보내지 않는다')
  await f.command(`/cu-resume ${f.cu.controller!.run!.runId}`)
  assert.match(after, /메모를 저장.*메모 열기.*저장 누르기/)
})

const ONE_PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

test('제어 중 표시는 입력보다 먼저 켜지고 끝나면 꺼진다', async (t) => {
  let marksAtFirstCall = 0
  const first: FauxResponseStep = () => {
    marksAtFirstCall = f.marks.length
    return observe()
  }
  const f: Awaited<ReturnType<typeof setup>> = await setup(t, [
    first,
    press('저장'),
    finish(),
    fauxAssistantMessage('끝'),
  ])
  f.driver.nodes = f.driver.nodes.map((n) => ({
    ...n,
    bounds: { ...f.driver.windows[0]!.bounds, width: 10, height: 10 },
  }))
  await f.command('/cu-start 저장')
  assert.equal(f.marks[0], 'raise', '조작할 창을 먼저 올린다')
  assert.equal(f.marks.filter((m) => m === 'raise').length, 1, '조작할 때마다 올리지 않는다')
  assert.match(f.marks[1] ?? '', /^show /)
  assert.equal(marksAtFirstCall, 2, '모델이 화면을 보기 전에 켜진다')
  assert.equal(f.marks[f.marks.indexOf('act') - 1], 'point', '누르기 직전에 자리를 가리킨다')
  assert.equal(f.marks.at(-1), 'hide')
})

const AWAKE = '실행하는 동안 PC가 잠들지 않게 할까요?'
const NOT_AWAKE = '절전을 막지 못했습니다. 그래도 진행할까요?'
/** 켜고 푼 순서를 적는 모의 절전 방지 */
function awake(fail = false) {
  const log: string[] = []
  const keepAwake: KeepAwake = async () => {
    log.push('hold')
    return fail
      ? { held: false, reason: '모의 실패' }
      : { held: true, hold: { release: async () => void log.push('release') } }
  }
  return { log, keepAwake }
}
const done = () => [observe(), press('저장'), finish(), fauxAssistantMessage('끝')]

test('T31 허락했을 때만 절전을 막고 끝나면 푼다', async (t) => {
  for (const [run, allow, asks, expected] of [
    [undefined, true, true, ['hold', 'release']],
    [undefined, false, true, []],
    [{ keepAwake: 'on' }, true, false, ['hold', 'release']],
    [{ keepAwake: 'off' }, true, false, []],
  ] as const) {
    const { log, keepAwake } = awake()
    const confirm = (title: string) => (title === AWAKE ? allow : !title.includes('마우스'))
    const f = await setup(t, done(), { keepAwake, confirm, ...(run ? { run } : {}) })
    await f.command('/cu-start 메모를 저장')
    assert.equal(f.cu.controller?.run?.state, 'COMPLETED')
    assert.deepEqual([f.asked.includes(AWAKE), log], [asks, [...expected]])
  }
})

test('T31 절전을 막지 못하면 계속할지 묻고, 거부하면 시작하지 않는다', async (t) => {
  const stopped = await setup(t, done(), { ...awake(true), confirm: (title) => title !== NOT_AWAKE })
  await stopped.session.prompt('/cu-start 메모를 저장')
  assert.deepEqual([stopped.asked.at(-1), stopped.cu.isActive()], [NOT_AWAKE, false])

  const went = await setup(t, done(), awake(true))
  await went.command('/cu-start 메모를 저장')
  assert.equal(went.cu.controller?.run?.state, 'COMPLETED')
})

test('T31 멈추면 풀고, 같은 Pi에서 재개하면 다시 묻지 않고 켠다', async (t) => {
  const { log, keepAwake } = awake()
  const stops = Array.from({ length: 4 }, () => fauxAssistantMessage('멈춤'))
  const f = await setup(t, [...stops, ...done()], { keepAwake })
  await f.command('/cu-start 메모를 저장')
  const run = f.cu.controller!.run!
  assert.deepEqual([run.state, log], ['PAUSED', ['hold', 'release']])
  await f.command(`/cu-resume ${run.runId}`)
  assert.deepEqual(log, ['hold', 'release', 'hold', 'release'])
  assert.equal(f.asked.filter((title) => title === AWAKE).length, 1)
})

test('T31 시작하지 못하면 절전 방지도 푼다', async (t) => {
  const { log, keepAwake } = awake()
  const f = await setup(t, [], { keepAwake })
  f.driver.capabilities = async () => Promise.reject(new Error('화면 없음'))
  await f.session.prompt('/cu-start 메모를 저장')
  assert.deepEqual([f.cu.isActive(), log], [false, ['hold', 'release']])
})

const down = () => fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 service unavailable' })
const FAST_RETRY = { retry: { enabled: true, maxRetries: 10, baseDelayMs: 1 } }

test('T12 Pi가 다시 요청하는 동안 RETRY_WAIT이고, 답을 받으면 이어 간다', async (t) => {
  const f = await setup(t, [down(), down(), ...done()], { settings: FAST_RETRY })
  const states: (string | undefined)[] = []
  f.session.subscribe((event) => event.type === 'auto_retry_start' && states.push(f.cu.controller?.run?.state))
  await f.command('/cu-start 메모를 저장')
  assert.deepEqual(states, ['RETRY_WAIT', 'RETRY_WAIT'])
  assert.deepEqual([f.cu.controller?.run?.state, f.cu.controller?.run?.transientRetries], ['COMPLETED', 0])
  assert.equal(f.driver.sent.length, 1)
})

test('T12 Pi 설정이 더 많아도 다시 요청은 3번까지고, 멈춘 뒤 이유를 알린다', async (t) => {
  const f = await setup(t, Array.from({ length: 9 }, down), { settings: FAST_RETRY })
  await f.command('/cu-start 메모를 저장')
  const run = f.cu.controller?.run
  assert.deepEqual([f.faux.state.callCount, run?.state, run?.stateReason], [4, 'PAUSED', 'model_error'])
  assert.equal(f.notes.filter((n) => n.includes('모델 서버가 답하지 않습니다')).length, 1)
})

test('T12 Pi의 자동 재시도를 껐으면 더 요청하지 않고 멈춘다', async (t) => {
  const f = await setup(t, [down(), down()], { settings: { retry: { enabled: false } } })
  await f.command('/cu-start 메모를 저장')
  assert.deepEqual([f.faux.state.callCount, f.cu.controller?.run?.stateReason], [1, 'model_error'])
})

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 300 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(ready())
}
const BACK = '화면 잠금이 풀렸습니다. 이어서 진행할까요?'
/** 첫 관측 뒤에 화면이 잠긴다 */
async function lockedRun(t: TestContext, more: Parameters<typeof setup>[2] = {}) {
  const f = await setup(t, [observe(), press('저장'), fauxAssistantMessage('멈춤'), ...done()], {
    heartbeatMs: 20,
    ...more,
  })
  const getTree = f.driver.getTree.bind(f.driver)
  let first = true
  f.driver.getTree = async (id) => {
    if (!first) return getTree(id)
    first = false
    const tree = await getTree(id)
    f.driver.session = { sessionReady: false, problem: 'locked' }
    await until(() => f.cu.controller?.run?.state === 'PAUSED')
    return tree
  }
  await f.command('/cu-start 메모를 저장')
  assert.deepEqual([f.cu.controller?.run?.stateReason, f.driver.sent.length], ['locked', 0])
  return f
}

test('T31 잠금이 풀리면 묻고, 승인하면 이어 간다', async (t) => {
  const f = await lockedRun(t)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(!f.asked.includes(BACK), '잠긴 동안에는 묻지 않는다')
  f.driver.session = { sessionReady: true }
  await until(() => f.cu.controller?.run?.state === 'COMPLETED')
  await f.session.waitForIdle()
  assert.deepEqual([f.asked.filter((title) => title === BACK).length, f.driver.sent.length], [1, 1])
})

test('T31 거부하면 다시 묻지 않고 멈춰 있는다. manual이면 묻지 않는다', async (t) => {
  const refused = await lockedRun(t, { confirm: (title) => title !== BACK && !title.includes('마우스') })
  const manual = await lockedRun(t, { run: { onUnlock: 'manual' } })
  for (const f of [refused, manual]) f.driver.session = { sessionReady: true }
  await until(() => refused.asked.includes(BACK))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(
    [refused, manual].map((f) => [f.asked.filter((title) => title === BACK).length, f.cu.controller?.run?.state]),
    [
      [1, 'PAUSED'],
      [0, 'PAUSED'],
    ],
  )
})

test('T31 /cu-resume의 질문이 열려 있으면 재개 질문을 겹쳐 띄우지 않고, 거부한 뒤에도 묻지 않는다', async (t) => {
  let answer = (_: boolean) => {}
  const open = new Promise<boolean>((resolve) => (answer = resolve))
  const f = await lockedRun(t, {
    confirm: (title) => (title === '이어서 진행할까요?' ? open : !title.includes('마우스')),
  })
  const command = f.session.prompt(`/cu-resume ${f.cu.controller?.run?.runId}`)
  await until(() => f.asked.includes('이어서 진행할까요?'))
  f.driver.session = { sessionReady: true }
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(!f.asked.includes(BACK), '질문이 겹침')
  answer(false)
  await command
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual([f.asked.includes(BACK), f.cu.controller?.run?.state], [false, 'PAUSED'])
})

const visual = () => fauxAssistantMessage(fauxToolCall('cu_observe', { targetId: 'app', mode: 'visual' }))
/** 캡처 두 장을 남기고 끝난 실행 */
async function captured(t: TestContext, more: Parameters<typeof setup>[2] = {}) {
  const f = await setup(t, [visual(), visual(), observe(), press('저장'), finish(), fauxAssistantMessage('끝')], more)
  let n = 0
  f.driver.capture = async (windowId) => {
    const path = join(f.appDir, `cap-${++n}.png`)
    writeFileSync(path, ONE_PIXEL)
    return { windowId, path, widthPx: 1, heightPx: 1, windowBounds: f.driver.windows[0]!.bounds }
  }
  await f.command('/cu-start 메모를 저장')
  return { ...f, run: f.cu.controller!.run! }
}

test('T30 캡처는 실행 폴더에만 남고 모델과 Pi 세션에는 경로가 가지 않는다', async (t) => {
  const f = await captured(t)
  assert.equal(readdirSync(join(f.appDir, 'runs', f.run.runId, 'captures')).length, 2)
  assert.deepEqual(
    readdirSync(f.appDir).filter((name) => name.endsWith('.png')),
    [],
  )
  assert.doesNotMatch(JSON.stringify(f.session.messages), /captures|art-|\.png/)
})

test('T30 /cu-report는 확인한 것과 고른 캡처만 내보낸다', async (t) => {
  let asks = 0
  const f = await captured(t, { select: (_title, options) => options[asks++ === 0 ? 2 : 0] })
  await f.session.prompt('/cu-report')
  const exported = /내보냈습니다: (.*)$/m.exec(f.notes.at(-1) ?? '')?.[1] ?? ''
  assert.ok(existsSync(exported), f.notes.at(-1))
  const files = readdirSync(join(exported, '..')).sort()
  assert.equal(files.length, 2)
  const body = readFileSync(exported, 'utf8')
  assert.match(body, /목표: 메모를 저장[^]*결과: 완료 \(사용자 확인\)/)
  assert.ok(body.includes(`](${files.find((name) => name.endsWith('.png'))})`))
  assert.equal(readFileSync(join(exported, '../../.gitignore'), 'utf8'), '*\n')
  assert.ok(existsSync(join(f.appDir, 'runs', f.run.runId, 'report/report.md')))
})

test('T30 내보내기를 거부하면 원본만 남긴다', async (t) => {
  const f = await captured(t, { confirm: (title) => !title.includes('내보낼까요') && !title.includes('마우스') })
  await f.session.prompt(`/cu-report ${f.run.runId}`)
  assert.match(f.notes.at(-1) ?? '', /보고서를 만들었습니다[^]*내보내지 않았습니다/)
  assert.ok(existsSync(join(f.appDir, 'runs', f.run.runId, 'report/report.md')))
  await f.session.prompt('/cu-report run-none')
  assert.match(f.notes.at(-1) ?? '', /보고서를 만들 실행이 없습니다/)
})
