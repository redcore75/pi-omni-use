import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { assemble } from '../../src/extension.ts'
import type { Session } from '../../src/pi-adapter/session.ts'
import { PLAN_TOOLS, TEST_TOOLS } from '../../src/pi-adapter/tools.ts'
import { button, MockDriver } from '../fixtures/mock-driver.ts'
import { startPi } from './pi-harness.ts'

const CASES = 20
type Context = Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]
type Call = Parameters<typeof fauxToolCall>

/** 모델에 가는 내용만 어림한다. 한글은 한 글자, 나머지는 세 글자를 1토큰으로, 메시지 형식은 20토큰으로 센다 */
function tokensOf(context: Context): number {
  const contents = context.messages.map((m): string => {
    if (typeof m.content === 'string') return m.content
    const parts = m.content.map((c) => {
      if (c.type === 'text') return c.text
      return c.type === 'toolCall' ? c.name + JSON.stringify(c.arguments) : ''
    })
    return parts.join('')
  })
  const all = contents.join('')
  const korean = all.match(/[가-힣]/g)?.length ?? 0
  return Math.round(korean + (all.length - korean) / 3 + contents.length * 20)
}

/** 지금까지의 대화를 보고 다음 도구를 부르는 모의 모델. 글로 답하면 한 차례가 끝난다 */
async function setup(t: TestContext, decide: (context: Context, calls: number) => Call | string, appDir?: string) {
  const dir = appDir ?? mkdtempSync(join(tmpdir(), 'omni 테스트 '))
  const docs = join(dir, 'docs')
  if (!appDir) {
    mkdirSync(docs)
    const body = Array.from({ length: CASES }, (_, i) => `## 기능 ${i + 1}\n${'설명 '.repeat(300)}\n`).join('')
    writeFileSync(join(docs, 'spec.md'), `# 명세\n${body}`)
    writeFileSync(join(docs, '.env'), 'PASSWORD=hunter2')
    const targets = [{ id: 'app', kind: 'desktop', app: {} }]
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ targets, storage: { minFreeBytes: 1 } }))
  }
  const driver = new MockDriver()
  // 케이스마다 관측이 커서 정리하지 않으면 32K를 넘는다
  driver.nodes.push(...Array.from({ length: 40 }, (_, i) => button(`항목 ${i} ${'가'.repeat(40)}`)))
  const sizes: number[] = []
  const asked: string[] = []
  const notes: string[] = []
  let calls = 0
  let session: Session | undefined
  const step: FauxResponseStep = (context) => {
    sizes.push(tokensOf(context))
    const next = decide(context, calls++)
    return fauxAssistantMessage(typeof next === 'string' ? next : fauxToolCall(...next))
  }
  const pi = await startPi({
    responses: Array.from({ length: 400 }, () => step),
    extension: (api) => {
      session = assemble(api, { appDir: dir, driver })
    },
    ui: {
      confirm: async (title) => (asked.push(title), !title.includes('마우스')),
      select: async (_title, options) => options[0],
      input: async () => undefined,
      notify: (message) => void notes.push(message),
      setStatus: () => {},
    },
  })
  t.after(async () => {
    await pi.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    pi.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    assert.deepEqual(pi.runtimeErrors, [])
  })
  const command = async (text: string) => {
    const settled = new Promise<void>((resolve) => {
      const off = pi.session.subscribe((event) => {
        if (event.type === 'agent_settled') {
          off()
          resolve()
        }
      })
    })
    await pi.session.prompt(text)
    await settled
  }
  return { ...pi, dir, docs, driver, sizes, asked, notes, cu: session!, command }
}

const lastResult = (context: Context): string =>
  context.messages
    .flatMap((m) => (m.role === 'toolResult' ? m.content : []))
    .flatMap((c) => (c.type === 'text' ? [c.text] : []))
    .at(-1) ?? ''

/** 문서를 읽고, 기능마다 케이스를 만들고, 하나씩 실행한다 */
function tester(tools: () => string[], stopAt = Number.POSITIVE_INFINITY) {
  const seen = { plan: [] as string[], test: [] as string[], guides: 0, done: 0 }
  let added = 0
  let phase: 'read' | 'add' | 'info' | 'finish' | 'test' = 'read'
  let step = 0
  const decide = (context: Context): Call | string => {
    const last = lastResult(context)
    if (last.includes('All cases are finished')) return '20개를 모두 실행했습니다.'
    if (last.includes('"yourTask":"')) {
      phase = 'test'
      step = 0
      seen.guides += last.split('How to test').length - 1
    }
    if (phase === 'read') {
      seen.plan = tools()
      phase = 'add'
      return ['cu_docs', { action: 'read', path: 'spec.md' }]
    }
    if (phase === 'add') {
      if (++added === CASES) phase = 'info'
      const args = { title: `기능 ${added}`, kind: 'desktop', steps: '1. 저장을 누른다', expected: '제목이 바뀐다' }
      return ['cu_plan', { action: 'add_case', ...args, source: `spec.md#기능-${added}` }]
    }
    if (phase === 'info') {
      phase = 'finish'
      return ['cu_plan', { action: 'set_info', scope: '전체 기능' }]
    }
    if (phase === 'finish') return ['cu_plan', { action: 'finish' }]
    seen.test = tools()
    step++
    if (seen.done === stopAt) return '잠시 쉬겠습니다.'
    if (step === 1) return ['cu_observe', { targetId: 'app' }]
    if (step === 2) {
      const { observationId, elements } = JSON.parse(last) as {
        observationId: string
        elements: { id: string; label: string }[]
      }
      return ['cu_act', { action: 'click', observationId, elementId: elements.find((e) => e.label === '저장')!.id }]
    }
    seen.done++
    return ['cu_verdict', { verdict: seen.done % 7 === 0 ? 'FAIL' : 'PASS', actual: '제목이 바뀜', evidenceIds: [] }]
  }
  return { seen, decide }
}

test('T22 모델이 인수 이름과 도구를 잘못 골라도 안내를 받아 케이스를 끝낸다', async (t) => {
  const seen: string[] = []
  let step = 0
  let id = ''
  const f = await setup(t, (context) => {
    const last = lastResult(context)
    seen.push(last)
    const found = /"observationId":"(obs-[^"]+)"/.exec(last)?.[1]
    if (found) id = found
    const element = /"id":"(e\d+)","role":"button","label":"저장"/.exec(last)?.[1] ?? 'e1'
    const steps: (Call | string)[] = [
      ['cu_plan', { action: 'set_info', scope: 'x' }],
      ['cu_plan', { action: 'add_case', title: 'x', kind: 'desktop', steps: '1. 저장', expected: 'x', priority: 5 }],
      ['cu_plan', { action: 'finish' }],
      ['cu_docs', { action: 'list' }],
      ['cu_observe', { targetId: 'app' }],
      ['cu_act', { action: 'key', keys: 'backspace,backspace', observationId: id }],
      ['cu_act', { action: 'click', observationId: id, targetElementId: element }],
      ['cu_verdict', { verdict: 'FAIL', actual: 'x', evidenceIds: [], severity: 'CRITICAL' }],
    ]
    return steps[step++] ?? '끝'
  })
  await f.command('/cu-test 저장 기능')
  const run = f.cu.store().latestRun()!
  assert.equal(run.state, 'COMPLETED', seen.join('\n'))
  const missing = seen.find((text) => text.includes('cu_docs cannot be used'))!
  assert.match(missing, /Use only: cu_observe, cu_act/)
  // 할 일이 들어가면 앞의 관측과 조작 결과가 정리된다
  assert.doesNotMatch(missing, /yourTask/)
  assert.ok(seen.some((text) => text.includes('one key or one shortcut')))
  assert.equal(f.driver.sent.length, 1)
  assert.equal(f.cu.store().tests.defects(run.runId)[0]?.severity, 'HIGH')
})

test('T22 32K 모델로 문서를 읽어 케이스 20개를 계획하고 실행하고 보고서를 만든다', async (t) => {
  const { seen, decide } = tester(() => f.session.getActiveToolNames())
  const f = await setup(t, decide)
  const before = f.session.getActiveToolNames()
  await f.command(`/cu-test --docs "${f.docs}" 기능을 모두 테스트`)
  const run = f.cu.store().latestRun()!
  assert.equal(run.state, 'COMPLETED', f.notes.join('\n'))
  assert.deepEqual(seen.plan, [...PLAN_TOOLS])
  assert.deepEqual(seen.test, [...TEST_TOOLS])
  assert.deepEqual(f.session.getActiveToolNames(), before)
  assert.deepEqual(f.asked, [
    '테스트를 시작할까요?',
    '실제 마우스와 키보드 사용도 허용할까요?',
    '이 플랜대로 테스트할까요?',
  ])
  // 케이스마다 안내 하나만 들어간다
  assert.equal(seen.guides, CASES)

  const cases = f.cu.store().tests.cases(run.runId)
  const count = (verdict: string) => cases.filter((c) => c.verdict === verdict).length
  assert.deepEqual([cases.length, count('PASS'), count('FAIL')], [20, 18, 2])
  const report = readFileSync(join(f.dir, 'runs', run.runId, 'report', 'report.md'), 'utf8')
  assert.match(report, /결과: 전체 20: PASS 18, FAIL 2/)
  assert.equal(report.match(/^### 문제 /gm)?.length, 2)
  assert.doesNotMatch(report, /미완료/)
  const plan = readFileSync(join(f.dir, 'runs', run.runId, 'report', 'plan.md'), 'utf8')
  assert.match(plan, /케이스가 없는 문서 항목|기능 20/)
  assert.doesNotMatch(report + plan, /hunter2|\.env/)

  // 시스템 프롬프트와 도구 설명, 답할 자리를 빼고도 32K에 들어간다
  const largest = Math.max(...f.sizes)
  assert.ok(largest < 32_768 * 0.6, `약 ${largest}토큰`)
  t.diagnostic(`가장 큰 대화 약 ${largest}토큰, 마지막 약 ${f.sizes.at(-1)}토큰`)
})

test('T22 도중에 멈추면 부분 결과를 남기고, 재개하면 다음 케이스부터 이어 간다', async (t) => {
  const first = tester(() => f.session.getActiveToolNames(), 3)
  let decide = first.decide
  const f = await setup(t, (context) => decide(context))
  await f.command(`/cu-test --docs "${f.docs}"`)
  const run = f.cu.store().latestRun()!
  assert.equal(run.state, 'PAUSED')
  assert.equal(f.driver.sent.length, 3)

  let resumed = ''
  decide = (context) => {
    resumed ||= JSON.stringify(context.messages.at(-1))
    return '확인했습니다.'
  }
  await f.command(`/cu-resume ${run.runId}`)
  assert.match(resumed, /Test case 4 \(4 of 20\)/)
  await f.session.prompt('/cu-resume ' + run.runId).catch(() => {})
  await f.session.prompt('/cu-stop').catch(() => {})
  const folder = join(f.dir, 'runs', run.runId, 'report')
  assert.ok(existsSync(folder) && readdirSync(folder).includes('report.md'))
  assert.match(readFileSync(join(folder, 'report.md'), 'utf8'), /미완료[\s\S]*PASS 3, 실행하지 않음 17/)
})

test('T24 문서 한도를 넘거나 폴더가 없으면 시작하지 않는다', async (t) => {
  const f = await setup(t, () => '끝')
  await f.session.prompt('/cu-test --docs /없는/폴더 x')
  await f.session.prompt('/cu-test')
  assert.equal(f.cu.controller, undefined)
  assert.equal(f.faux.state.callCount, 0)
  assert.match(f.notes.at(-1)!, /사용법/)
})
