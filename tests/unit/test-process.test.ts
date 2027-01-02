import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildTestReport, countVerdicts } from '../../src/cli/test-report.ts'
import type { CommandResult } from '../../src/core/ports.ts'
import type { PlanArgs, VerdictArgs } from '../../src/schemas/tools.ts'
import { parseTest } from '../../src/pi-adapter/commands.ts'
import { type Docs, TestProcess } from '../../src/workflows/test-process.ts'
import { button } from '../fixtures/mock-driver.ts'
import { fixture } from '../fixtures/run-fixture.ts'

const node = process.execPath
const TEST = {
  systemChecks: [{ id: 'status', description: '서비스 상태', command: node }],
  systemTasks: [
    { id: 'restart', description: '다시 시작', command: node, args: ['restart.js'] },
    { id: 'save', description: '설정 백업', command: node, role: 'backup' },
    { id: 'load', description: '설정 복원', command: node, role: 'restore' },
  ],
}
const TARGETS = [
  { id: 'app', kind: 'desktop', app: {} },
  { id: 'shop', kind: 'web', url: 'http://localhost:3000/' },
]
const ok = { started: true, exitCode: 0, output: 'done' }

function docsOf(files: Record<string, string>): Docs {
  const all = Object.entries(files).map(([path, body]) => ({ path, sha256: '', bytes: body.length }))
  return {
    root: '/docs',
    files: [
      ...all.map((f) => ({ ...f, status: 'UNREAD' as const })),
      { path: 'x.pdf', sha256: '', bytes: 1, status: 'UNSUPPORTED' as const },
    ],
    read: (path) => files[path],
  }
}

function setup(settings: { docs?: Docs; answers?: (boolean | undefined)[]; config?: object; comment?: string } = {}) {
  const f = fixture({
    ...(settings.answers ? { answers: settings.answers } : {}),
    config: { targets: TARGETS, test: TEST, ...settings.config },
  })
  const { test: registered } = f.deps.config
  const flow = new TestProcess({
    store: f.store.tests,
    clock: f.clock,
    targets: f.deps.config.targets,
    checks: registered.systemChecks,
    tasks: registered.systemTasks,
    newId: f.deps.newId,
    docs: settings.docs,
  })
  const ran: string[] = []
  const results: CommandResult[] = []
  const plans: string[] = []
  f.deps.tests = flow
  f.deps.system = { run: async (c) => (ran.push([c.command, ...(c.args ?? [])].join(' ')), results.shift() ?? ok) }
  f.deps.showPlan = (run) => (plans.push(run.runId), { text: '플랜', ask: settings.answers !== undefined })
  f.deps.askText = async () => settings.comment
  const begin = (more: object = {}) =>
    f.controller.start({
      goal: '주문 테스트',
      targetId: 'app',
      physicalInput: false,
      configHash: 'h',
      dataRoot: 'x',
      environment: 'local',
      test: more,
    })
  const parse = (reply: { text: string }) => JSON.parse(reply.text)
  const plan = async (args: PlanArgs) => parse(await f.controller.plan(args))
  const add = (title: string, more: Partial<PlanArgs> = {}) =>
    plan({ action: 'add_case', title, kind: 'desktop', steps: '1. 누른다', expected: '보인다', ...more })
  const verdict = async (value: VerdictArgs['verdict'], more: Partial<VerdictArgs> = {}) => {
    f.controller.newTurn()
    f.clock.time++
    return parse(await f.controller.verdict({ verdict: value, actual: `본 것 ${value}`, evidenceIds: [], ...more }))
  }
  const approve = async () => {
    await plan({ action: 'set_info', scope: '주문' })
    const first = await plan({ action: 'finish' })
    return first.ok ? first : plan({ action: 'finish' })
  }
  const verdicts = (runId: string) => f.store.tests.cases(runId).map((c) => [c.seq, c.verdict])
  return { ...f, flow, ran, results, plans, begin, plan, add, verdict, approve, verdicts, parse }
}

test('T22 플랜을 확인받은 뒤 케이스를 차례로 판정하고, 선행 케이스가 실패하면 막힌 것으로 적는다', async () => {
  const f = setup({ answers: [true] })
  const { runId } = await f.begin()
  assert.match(f.controller.summary()!, /writing a test plan/)
  // 플랜 단계에는 앱을 바꾸거나 판정할 수 없다
  assert.equal((await f.verdict('PASS')).error, 'POLICY_DENIED')
  await f.add('나중', { priority: 3 })
  await f.add('먼저', { priority: 1 })
  await f.add('의존', { priority: 1, dependsOn: 2 })
  const started = await f.approve()
  assert.match(started.yourTask, /Test case 2 \(1 of 3\): 먼저[\s\S]*How to test a desktop app/)
  assert.doesNotMatch(started.yourTask, /How to test a web page|service/)
  assert.match(f.asked[0]!, /이 플랜대로/)
  const failed = await f.verdict('FAIL', { severity: 'HIGH' })
  assert.match(failed.recorded, /case 2 FAIL/)
  assert.match(failed.yourTask, /Test case 1/)
  const last = await f.verdict('PASS')
  assert.match(last.yourTask, /All cases are finished/)
  assert.deepEqual(f.verdicts(runId), [
    [1, 'PASS'],
    [2, 'FAIL'],
    [3, 'BLOCKED'],
  ])
  assert.equal(f.store.getRun(runId)?.state, 'COMPLETED')
  const [defect] = f.store.tests.defects(runId)
  assert.equal(defect?.severity, 'HIGH')
  // 실제로 본 관측만 증거가 된다
  assert.equal(defect?.evidenceIds.length, 1)
  assert.match(countVerdicts(f.store.tests.cases(runId)).text, /^전체 3: PASS 1, FAIL 1, BLOCKED 1$/)
})

test('T22 코드가 글자를 확인하고, 모델의 통과와 다르면 REVIEW로 적는다', async () => {
  const f = setup()
  const { runId } = await f.begin()
  f.driver.texts = ['저장했습니다']
  await f.add('보임', { checkText: '저장했습니다' })
  await f.add('안 보임', { checkText: '없는 글자' })
  await f.add('실패라는데 보임', { checkText: '저장했습니다' })
  await f.approve()
  await f.verdict('PASS')
  const again = await f.verdict('PASS')
  assert.equal(again.ok, false)
  assert.match(again.next, /없는 글자/)
  assert.match((await f.verdict('PASS')).recorded, /REVIEW/)
  assert.match((await f.verdict('FAIL')).recorded, /REVIEW/)
  const cases = f.store.tests.cases(runId)
  assert.deepEqual(
    cases.map((c) => [c.verdict, c.attempts[0]?.verifiedBy]),
    [
      ['PASS', 'code'],
      ['REVIEW', 'model'],
      ['REVIEW', 'model'],
    ],
  )
})

test('T25 참조 문서에 없는 확인 글자는 코드 판정에 쓰지 않는다', async () => {
  const f = setup({ docs: docsOf({ 'rules.md': '# 수량 제한\n벗어나면 "3개까지입니다"를 보여 준다.' }) })
  const { runId } = await f.begin()
  const source = 'rules.md#수량-제한'
  assert.equal((await f.add('문서의 글자', { source, checkText: '3개까지입니다' })).note, undefined)
  await f.add('설명문 속의 글자', { source, checkText: '"3개까지입니다" 메시지 확인' })
  assert.match((await f.add('지어낸 글자', { source, checkText: '주문이 추가되었습니다' })).note, /not a screen text/)
  await f.add('문서의 설명', { source, checkText: '벗어나면' })
  assert.deepEqual(
    f.store.tests.cases(runId).map((c) => c.checkText),
    ['3개까지입니다', '3개까지입니다', undefined, undefined],
  )
})

test('T22 글자로 적은 줄바꿈을 줄바꿈으로 바꾸고 경로는 그대로 둔다', async () => {
  const f = setup()
  const { runId } = await f.begin()
  await f.add('줄바꿈', { steps: '1. 누른다\\n2. C:\\new를 연다' })
  assert.equal(f.store.tests.cases(runId)[0]?.steps, '1. 누른다\n2. C:\\new를 연다')
})

test('T25 웹 케이스는 시작 주소부터 열고, 선행 케이스가 있거나 재개하면 이어서 한다', async () => {
  const f = setup()
  const opened: [string, boolean][] = []
  Object.assign(f.driver, {
    prepare: async (id: string, o: { fresh?: boolean }) => void opened.push([id, o.fresh === true]),
  })
  const { runId } = await f.begin()
  await f.add('하나', { kind: 'web', priority: 1 })
  await f.add('둘', { kind: 'web', priority: 2 })
  await f.add('둘에 이어서', { kind: 'web', priority: 3, dependsOn: 2 })
  opened.length = 0
  await f.approve()
  assert.deepEqual(opened.splice(0), [['shop', true]])
  await f.verdict('FAIL', { repeat: true })
  assert.deepEqual(opened.splice(0), [['shop', true]])
  f.controller.pause('user')
  await f.controller.resume(runId, 'h', new Map())
  assert.ok(opened.length > 0 && opened.splice(0).every(([, fresh]) => !fresh))
  await f.verdict('FAIL')
  assert.deepEqual(opened.splice(0), [['shop', true]])
  await f.verdict('PASS')
  assert.deepEqual(opened, [])
})

test('T25 선행 케이스를 이어 쓰는 케이스는 그 바로 뒤에 한다', async () => {
  const f = setup()
  await f.begin()
  await f.add('주문', { kind: 'web' })
  await f.add('무관', { kind: 'web' })
  await f.add('주문 취소', { kind: 'web', dependsOn: 1 })
  await f.approve()
  assert.match((await f.verdict('PASS')).yourTask, /Test case 3 /)
  assert.match((await f.verdict('PASS')).yourTask, /Test case 2 /)
})

test('T25 플랜을 쓰는 동안 앱이 꺼져 있으면 없는 도구를 안내하지 않는다', async () => {
  const f = setup()
  await f.begin()
  f.driver.windows = []
  const { error, next } = f.parse(await f.controller.observe({ targetId: 'app' }))
  assert.equal(error, 'TARGET_NOT_READY')
  assert.match(next, /Write the plan without/)
  assert.doesNotMatch(next, /cu_act|cu_wait/)
})

test('T26 점검하지 않은 PASS는 재개한 뒤에도 받지 않고, 점검할 수 없으면 REVIEW로 적는다', async () => {
  const f = setup({ answers: [true, true, true, true] })
  const { runId } = await f.begin()
  await f.add('다시 시작', { kind: 'system', targetId: 'app' })
  await f.approve()
  for (const taskId of ['save', 'restart']) {
    f.controller.newTurn()
    assert.equal((await f.act({ action: 'run_task', taskId })).ok, true)
    if (taskId === 'save') await f.verdict('PASS')
  }
  f.controller.pause('user')
  await f.controller.resume(runId, 'h', new Map())
  assert.match((await f.verdict('PASS')).next, /did not check the result[\s\S]*BLOCKED/)
  assert.match((await f.verdict('PASS')).recorded, /REVIEW/)
})

test('T26 시스템 케이스가 아니면 등록한 작업을 실행하지 않는다', async () => {
  const f = setup({ answers: [true, true] })
  await f.begin()
  await f.add('시작', { steps: '1. restart를 실행한다' })
  await f.approve()
  f.controller.newTurn()
  assert.equal((await f.act({ action: 'run_task', taskId: 'restart' })).error, 'POLICY_DENIED')
  assert.deepEqual(f.ran, [])
})

test('T22 다시 실행해 결과가 달라지면 둘 다 남기고 REVIEW로 적는다', async () => {
  const f = setup()
  const { runId } = await f.begin()
  await f.add('가끔 실패')
  await f.approve()
  const repeat = await f.verdict('FAIL', { repeat: true, otherProblem: '메뉴 글자가 깨짐 password=hunter2' })
  assert.match(repeat.yourTask, /attempt 2/)
  await f.verdict('PASS')
  const [flaky, found] = f.store.tests.cases(runId)
  assert.deepEqual([flaky?.verdict, flaky?.attempts.map((a) => a.verdict)], ['REVIEW', ['FAIL', 'PASS']])
  assert.equal(f.store.tests.defects(runId)[0]?.actual, '본 것 FAIL')
  // 플랜에 없던 문제는 추가된 케이스로 남는다
  assert.deepEqual([found?.added, found?.verdict], [true, 'REVIEW'])
  assert.doesNotMatch(JSON.stringify(found), /hunter2/)
})

test('T22 멈췄다가 재개하면 판정한 케이스를 건너뛰고, 메모와 보낸 조작은 케이스마다 비운다', async () => {
  const f = setup()
  const { runId } = await f.begin()
  for (const title of ['하나', '둘', '셋']) await f.add(title)
  await f.approve()
  const { id, el } = await f.look()
  await f.act({ action: 'click', observationId: id, elementId: el('저장') })
  await f.controller.note({ done: '저장 누름', next: '확인' })
  assert.match(f.controller.summary()!, /저장 누름/)
  await f.verdict('PASS')
  assert.doesNotMatch(f.controller.summary()!, /저장 누름|already sent/)
  f.controller.pause('user')
  await f.controller.resume(runId, 'h', new Map())
  assert.match(f.controller.summary()!, /Test case 2 \(2 of 3\): 둘/)
  f.controller.stop()
  const run = f.store.getRun(runId)!
  const report = buildTestReport(run, f.store.history(runId)!, {
    test: f.store.tests.getTest(runId)!,
    cases: f.store.tests.cases(runId),
    defects: [],
    docs: [],
    changedDocs: [],
    webErrors: [],
    webGaps: [],
    environment: {},
    unrestored: [],
  })
  assert.match(report, /미완료[\s\S]*전체 3: PASS 1, 실행하지 않음 2/)
})

test('T22 플랜을 거부하면 바꿀 것을 모델에 알리고, 답하지 않으면 멈춘다', async () => {
  const f = setup({ answers: [false, undefined], comment: '취소도 넣어 주세요' })
  const { runId } = await f.begin()
  await f.add('주문')
  await f.plan({ action: 'set_info', scope: '주문' })
  // 등록한 작업이 있는데 시스템 케이스가 없으면 한 번 알린다
  assert.match((await f.plan({ action: 'finish' })).systemCases, /kind system/)
  assert.match((await f.plan({ action: 'finish' })).next, /취소도 넣어 주세요/)
  assert.equal(f.flow.phase(runId), 'PLAN')
  assert.equal((await f.plan({ action: 'finish' })).error, 'SESSION_UNAVAILABLE')
  assert.deepEqual([f.store.getRun(runId)?.state, f.store.getRun(runId)?.stateReason], ['PAUSED', 'plan'])
})

test('T23 근거는 실제 문서에 있는 위치만 받고, 빠진 항목과 읽지 못한 파일을 알린다', async () => {
  const docs = docsOf({
    'order.md': '# 주문\n하루 3개까지\n## 주문 취소\n암호: hunter2\n## 환불\n7일\n',
    'b.txt': '배송은 2일',
  })
  const f = setup({ docs })
  const { runId } = await f.begin({ docsDir: '/docs' })
  const call = async (args: object) => f.parse(await f.controller.docs(args as never))
  assert.match(
    (await call({ action: 'list' })).files,
    /order\.md\n {2}#주문\n {2}#주문-취소[\s\S]*x\.pdf \(cannot be read/,
  )
  const part = await call({ action: 'read', path: 'order.md', section: '주문 취소' })
  assert.equal(part.text, '## 주문 취소\n암호: [hidden]')
  assert.deepEqual((await call({ action: 'search', query: '3개' })).found, [
    { source: 'order.md#주문', line: '하루 3개까지' },
  ])
  assert.equal((await call({ action: 'read', path: '../etc/passwd' })).error, 'INVALID_ARGS')
  const wrong = await f.add('지어냄', { source: 'order.md#없는-제목' })
  assert.match(wrong.detail, /source section not found.*주문-취소/)
  await f.add('취소', { source: 'order.md#주문 취소' })
  await f.add('추정')
  await f.plan({ action: 'set_info', scope: '주문' })
  const gaps = await f.plan({ action: 'finish' })
  assert.equal(gaps.ok, false)
  assert.deepEqual(gaps.casesWithoutSource, [2])
  assert.deepEqual(gaps.sectionsWithoutCase, ['order.md#주문', 'order.md#환불', 'b.txt'])
  assert.deepEqual(gaps.unreadFiles, ['b.txt', 'x.pdf'])
  assert.equal(f.store.tests.cases(runId)[0]?.sourceRef, 'order.md#주문-취소')
  // 일부러 뺐으면 그대로 끝낼 수 있다
  assert.match((await f.plan({ action: 'finish' })).yourTask, /Test case 1/)
  // 테스트 단계에는 문서를 읽지 않는다
  assert.equal((await call({ action: 'list' })).error, 'POLICY_DENIED')
})

test('플랜에 쓸 수 없는 케이스는 이유를 알리고 거부한다', async () => {
  const f = setup()
  await f.begin()
  assert.match((await f.plan({ action: 'finish' })).detail, /at least one case/)
  assert.match((await f.add('x', { steps: ' ' })).detail, /needs steps/)
  assert.match((await f.add('x', { kind: 'web', targetId: 'app' })).detail, /one of: shop/)
  f.controller.stop()
  const g = setup()
  const { runId } = await g.begin()
  await g.add('x')
  await g.add('y', { dependsOn: 1 })
  assert.match((await g.add('z', { dependsOn: 9 })).detail, /dependsOn/)
  assert.match((await g.plan({ action: 'remove_case', caseNumber: 1 })).detail, /case 2 depends/)
  await g.plan({ action: 'remove_case', caseNumber: 2 })
  assert.deepEqual(g.verdicts(runId), [[1, null]])
})

test('케이스의 대상이 다르면 바꾸고, 열 수 없으면 막힌 것으로 적고 넘어간다', async () => {
  const f = setup()
  const prepared: string[] = []
  let broken = true
  Object.assign(f.driver, {
    prepare: async (id: string) => {
      prepared.push(id)
      if (id === 'shop' && broken) throw new Error('브라우저 없음')
    },
  })
  const { runId } = await f.begin()
  await f.add('웹 1', { kind: 'web', priority: 1 })
  await f.add('앱')
  await f.add('웹 2', { kind: 'web', priority: 3 })
  await f.approve()
  assert.equal(f.controller.run?.targetId, 'app')
  broken = false
  const next = await f.verdict('PASS')
  assert.match(next.yourTask, /웹 2[\s\S]*How to test a web page/)
  assert.equal(f.controller.run?.targetId, 'shop')
  // 재개해도 지금 케이스의 대상으로 돌아온다
  f.controller.pause('user')
  await f.controller.resume(runId, 'h', new Map())
  assert.equal(f.controller.run?.targetId, 'shop')
  assert.deepEqual(prepared, ['app', 'shop', 'shop', 'app', 'shop'])
  assert.deepEqual(f.verdicts(runId).slice(0, 2), [
    [1, 'BLOCKED'],
    [2, 'PASS'],
  ])
})

test('T26 등록한 점검만 읽고, 작업은 매번 승인받고, 백업과 복원을 앞뒤에 넣는다', async () => {
  const f = setup({ answers: [true, true, false, true, true] })
  const { runId } = await f.begin()
  const check = async (query: string) => {
    f.controller.newTurn()
    return f.parse(await f.controller.observe({ targetId: 'app', mode: 'system', query }))
  }
  const task = async (taskId: string) => {
    f.controller.newTurn()
    return f.act({ action: 'run_task', taskId })
  }
  assert.match((await check('rm -rf')).detail, /registered check: status/)
  assert.deepEqual(f.ran, [])
  f.results.push({ started: true, exitCode: 0, output: 'running' })
  const seen = await check('status')
  assert.deepEqual([seen.ok, seen.output], [true, 'running'])
  // 플랜 단계에서는 작업을 실행하지 않는다
  assert.equal((await task('restart')).error, 'POLICY_DENIED')
  await f.add('다시 시작', { kind: 'system', targetId: 'app' })
  const first = await f.approve()
  assert.match(first.yourTask, /백업: 설정 백업[\s\S]*run_task and taskId save/)
  assert.match((await f.verdict('PASS')).next, /has not succeeded/)
  // 백업하기 전에는 다른 작업을 실행하지 않는다
  assert.match((await task('restart')).detail, /only the task save/)
  assert.equal((await task('save')).ok, true)
  assert.match(f.asked.at(-1)!, /save: 설정 백업/)
  const middle = await f.verdict('PASS')
  assert.match(middle.yourTask, /How to test a service[\s\S]*/)
  assert.match(middle.yourTask, /Registered tasks: restart \(다시 시작\)\n/)
  assert.deepEqual(f.flow.unrestored(runId), ['load'])
  assert.match((await task('load')).detail, /own cases/)
  const before = f.ran.length
  assert.equal((await task('restart')).error, 'APPROVAL_DENIED')
  assert.equal((await task('format')).error, 'POLICY_DENIED')
  assert.equal(f.ran.length, before)
  const done = await task('restart')
  assert.deepEqual([done.ok, done.exitCode, done.output], [true, 0, 'done'])
  // 작업의 종료 코드만으로 통과시키지 않는다. mode를 빠뜨린 점검도 점검으로 실행한다
  assert.match((await f.verdict('PASS')).next, /did not check the result[\s\S]*status/)
  f.controller.newTurn()
  f.results.push({ started: true, exitCode: 0, output: 'running' })
  assert.equal(f.parse(await f.controller.observe({ targetId: 'app', query: 'status' })).output, 'running')
  assert.match((await f.verdict('PASS', { evidenceIds: ['obs-없음'] })).yourTask, /복원: 설정 복원/)
  assert.equal((await task('load')).ok, true)
  await f.verdict('PASS')
  assert.equal(f.store.getRun(runId)?.state, 'COMPLETED')
  assert.deepEqual(f.flow.unrestored(runId), [])
  assert.ok(f.store.tests.cases(runId).every((c) => c.verdict === 'PASS'))
})

test('T26 백업하지 못하면 시스템 케이스를 실행하지 않는다', async () => {
  const f = setup({ answers: [true] })
  const { runId } = await f.begin()
  await f.add('다시 시작', { kind: 'system', targetId: 'app' })
  await f.approve()
  await f.verdict('BLOCKED')
  assert.deepEqual(f.verdicts(runId), [
    [1, 'BLOCKED'],
    [2, 'BLOCKED'],
    [3, 'BLOCKED'],
  ])
  assert.deepEqual(f.flow.unrestored(runId), [])
})

test('T26 시간을 넘긴 작업은 결과를 모르는 것으로 두고 다시 실행하지 않는다', async () => {
  const f = setup({ answers: [true, true] })
  await f.begin()
  await f.add('x', { kind: 'system', targetId: 'app' })
  await f.approve()
  f.results.push({ started: true, exitCode: null, output: '' })
  f.controller.newTurn()
  const late = await f.act({ action: 'run_task', taskId: 'save' })
  assert.deepEqual([late.delivery, late.error], ['uncertain', 'DELIVERY_UNKNOWN'])
  f.controller.newTurn()
  assert.equal((await f.act({ action: 'run_task', taskId: 'save' })).error, 'DELIVERY_UNKNOWN')
  assert.equal(f.ran.length, 1)
  assert.equal((await f.verdict('PASS')).error, 'DELIVERY_UNKNOWN')
})

test('일반 실행에서는 점검과 작업, 테스트 도구를 쓸 수 없다', async () => {
  const f = setup()
  await f.start()
  assert.equal((await f.act({ action: 'run_task', taskId: 'restart' })).error, 'POLICY_DENIED')
  const check = f.parse(await f.controller.observe({ targetId: 'app', mode: 'system', query: 'status' }))
  assert.equal(check.error, 'POLICY_DENIED')
  assert.equal((await f.plan({ action: 'finish' })).error, 'POLICY_DENIED')
  assert.equal((await f.verdict('PASS')).error, 'POLICY_DENIED')
  assert.deepEqual(f.ran, [])
})

test('T22 다시 실행하면 실패한 케이스를 먼저, 의존 관계를 지켜 실행한다', async () => {
  const f = setup()
  const { runId } = await f.begin()
  await f.add('통과 1', { priority: 1 })
  await f.add('실패', { dependsOn: 1, priority: 2 })
  await f.add('통과 2', { priority: 2 })
  await f.approve()
  await f.verdict('PASS')
  await f.verdict('FAIL')
  await f.verdict('PASS')
  const again = await f.begin({ retryOf: runId })
  assert.equal(f.flow.phase(again.runId), 'TEST')
  assert.deepEqual(
    f.store.tests.cases(again.runId).map((c) => [c.title, c.dependsOn]),
    [
      ['실패', 2],
      ['통과 1', undefined],
      ['통과 2', undefined],
    ],
  )
  assert.match(f.controller.summary()!, /통과 1/)
  await f.verdict('PASS')
  assert.match(f.controller.summary()!, /: 실패/)
  f.controller.stop()
  await assert.rejects(f.begin({ retryOf: 'run-없음' }), /찾을 수 없습니다/)
})

test('보고서에 화면과 문서의 글자가 링크나 표로 바뀌지 않는다', async () => {
  const f = setup()
  const { runId } = await f.begin()
  f.driver.nodes.push(button('x'))
  await f.add('[x](http://evil) | <img src=x>')
  await f.approve()
  await f.verdict('FAIL', { actual: '# 제목\n| a | ![x](http://evil) `' })
  const report = buildTestReport(f.store.getRun(runId)!, f.store.history(runId)!, {
    test: f.store.tests.getTest(runId)!,
    cases: f.store.tests.cases(runId),
    defects: f.store.tests.defects(runId),
    docs: [],
    changedDocs: ['a.md'],
    webErrors: [],
    webGaps: [{ from: 0, to: 1 }],
    environment: { 모델: 'm' },
    unrestored: ['load'],
  })
  assert.doesNotMatch(report, /\]\(http|<img|\n# 제목/)
  assert.match(report, /수집하지 못함/)
  assert.match(report, /복원하지 못한 작업: load/)
  assert.match(report, new RegExp(`--retry ${runId}`))
})

test('/cu-test의 폴더와 다시 실행할 ID를 나눠 읽는다', () => {
  assert.deepEqual(parseTest('--docs "./내 문서" "주문 테스트"'), { docs: './내 문서', request: '주문 테스트' })
  assert.deepEqual(parseTest('주문 --docs=./d'), { docs: './d', request: '주문' })
  assert.deepEqual(parseTest('--retry run-1'), { retry: 'run-1', request: '' })
  assert.throws(() => parseTest('--doc x'), /사용법/)
  assert.throws(() => parseTest('--docs'), /사용법/)
})
