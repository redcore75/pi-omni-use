import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Element } from '../../src/core/context/delta-snapshot.ts'
import { ContextMetrics } from '../../src/core/context/context-metrics.ts'
import { type Limits, ObservationTracker, refind, SAME_ELEMENTS } from '../../src/core/observation.ts'
import type { TreeNode } from '../../src/core/ports.ts'
import { button, MockDriver } from '../fixtures/mock-driver.ts'

const limits: Limits = { maxElements: 30, maxBytes: 4096, maxDeltaBytes: 2048, maxDeltas: 20 }

function setup(custom: Partial<Limits> = {}) {
  const driver = new MockDriver()
  let n = 0
  const tracker = new ObservationTracker('app', { ...limits, ...custom }, () => `obs-${++n}`)
  const observe = async (query?: string) => {
    const window = driver.windows[0]!
    const observation = tracker.record(window, await driver.getTree(window.id))
    return tracker.render(observation, query)
  }
  return { driver, tracker, observe }
}
const labels = (result: Record<string, unknown>, key: string) => (result[key] as Element[]).map((e) => e.label)

test('T03 처음에는 전체, 다음에는 추가와 변경과 삭제만 돌려준다', async () => {
  const { driver, observe } = setup()
  const first = await observe()
  assert.deepEqual(labels(first, 'elements'), ['저장', '본문'])

  driver.nodes = [button('취소'), { ...driver.field('본문'), value: '가' }]
  const second = await observe()
  assert.equal(second.elements, undefined)
  assert.deepEqual(labels(second, 'changes'), ['취소', '본문'])
  assert.deepEqual(second.removed, [(first.elements as Element[])[0]!.id])

  assert.equal(second.note, undefined)
  const same = await observe()
  assert.deepEqual([same.changes, same.removed, same.note], [[], [], SAME_ELEMENTS])
})

test('T28 기준 관측이 사라졌거나 변경분이 길게 이어지면 전체를 다시 보낸다', async () => {
  const { tracker, observe } = setup({ maxDeltas: 2 })
  await observe()
  tracker.forgetBase()
  assert.ok((await observe()).elements)
  const kinds = []
  for (let i = 0; i < 4; i++) kinds.push((await observe()).elements ? '전체' : '변경분')
  assert.deepEqual(kinds, ['변경분', '변경분', '전체', '변경분'])
})

test('요소 30개와 4KB를 넘지 않고 잘리면 표시한다', async () => {
  const { driver, tracker, observe } = setup()
  driver.nodes = Array.from({ length: 100 }, (_, i) => button(`단추 ${i}`))
  const many = await observe()
  assert.equal((many.elements as Element[]).length, 30)
  assert.equal(many.truncated, true)

  tracker.forgetBase()
  driver.nodes = Array.from({ length: 30 }, (_, i) => button(`${i}${'가'.repeat(500)}`))
  const long = await observe()
  assert.ok(Buffer.byteLength(JSON.stringify(long)) <= 4096)
  assert.equal(long.truncated, true)
})

test('query로 찾은 일부 결과는 다음 변경분의 기준이 되지 않는다', async () => {
  const { observe } = setup()
  await observe()
  assert.deepEqual(labels(await observe('본문'), 'elements'), ['본문'])
  assert.ok((await observe()).elements)
})

test('암호 입력란의 값과 보이지 않는 요소는 결과에 넣지 않는다', async () => {
  const { driver, observe } = setup()
  driver.nodes = [
    button('암호', { role: 'textfield', value: 'sentinel-secret', secure: true }),
    button('숨김', { visible: false }),
  ]
  const text = JSON.stringify(await observe())
  assert.doesNotMatch(text, /sentinel-secret|숨김/)
})

test('T27-01, 02, 08 대상을 하나로 정할 수 없으면 거부한다', () => {
  const target: TreeNode = button('저장', { nativeId: 'save' })
  const tree = (nodes: TreeNode[], complete = true) => ({ windowId: 'w1', complete, nodes })
  assert.equal(refind(target, tree([button('저장', { nativeId: 'save', ref: '새 참조' })])).ref, '새 참조')
  assert.throws(() => refind(target, tree([button('삭제', { nativeId: 'delete' })])), { code: 'STALE_OBSERVATION' })
  assert.throws(() => refind(target, tree([target, target])), { code: 'AMBIGUOUS_TARGET' })
  assert.throws(() => refind(target, tree([], false)), { code: 'OBSERVATION_INCOMPLETE' })
  assert.throws(() => refind(target, tree([{ ...target, enabled: false }])), { code: 'TARGET_NOT_READY' })
})

test('T27-02 역할과 이름이 같으면 요청했을 때만 값으로 하나를 고른다', () => {
  const row = (value: string | undefined, ref: string, more: Partial<TreeNode> = {}): TreeNode => {
    const { value: _, ...node } = button('', { role: 'textfield', ref, ...more })
    return value === undefined ? node : { ...node, value }
  }
  const tree = (...nodes: TreeNode[]) => ({ windowId: 'w1', complete: true, nodes })
  const rows = [row('자료17', 'a'), row('자료18', 'b'), row('자료19', 'c')]
  const byValue = { byValue: true }
  assert.equal(refind(row('자료18', '옛 참조'), tree(...rows), byValue).ref, 'b')

  const ambiguous = { code: 'AMBIGUOUS_TARGET' }
  assert.throws(() => refind(row('자료18', ''), tree(...rows)), ambiguous)
  assert.throws(() => refind(row('자료18', ''), tree(...rows, row('자료18', 'd')), byValue), ambiguous)
  assert.throws(() => refind(row('자료20', ''), tree(...rows), byValue), ambiguous)
  assert.throws(() => refind(row('', ''), tree(row('', 'a'), ...rows), byValue), ambiguous)
  assert.throws(() => refind(row(undefined, ''), tree(row(undefined, 'a'), ...rows), byValue), ambiguous)
  const secret = row('자료18', 'b', { secure: true })
  assert.throws(() => refind(secret, tree(secret, rows[0]!), byValue), ambiguous)
})

test('T03 조작할 수 없는 글자는 따로 보내고 다음에는 바뀐 것만 보낸다', async () => {
  const { driver, observe } = setup()
  driver.texts = ['식은 12', '표준']
  assert.deepEqual((await observe()).texts, ['식은 12', '표준'])
  const same = await observe()
  assert.deepEqual([same.texts, same.note], [undefined, SAME_ELEMENTS])
  driver.texts = ['식은 12 +', '표준']
  const next = await observe()
  assert.deepEqual([next.texts, next.removedTexts, next.note], [['식은 12 +'], ['식은 12'], undefined])
  assert.deepEqual((await observe('표준')).texts, ['표준'])

  driver.texts = Array.from({ length: 100 }, (_, i) => `${i} ${'가'.repeat(60)}`)
  driver.nodes = Array.from({ length: 30 }, (_, i) => button(`${i}${'가'.repeat(70)}`))
  const long = await observe()
  assert.ok(Buffer.byteLength(JSON.stringify(long)) <= 4096)
  assert.ok((long.elements as Element[]).length > 5, '글자가 요소를 밀어내지 않는다')
})

const row = (name: string) => button(name, { role: 'option' })
const toolbar = Array.from({ length: 60 }, (_, i) => button(`도구 ${i}`))

test('버튼이 많아도 목록 항목을 보내고, 보내지 못하던 자리에 생긴 항목도 알린다', async () => {
  const { driver, observe } = setup()
  driver.nodes = [...toolbar, ...Array.from({ length: 40 }, (_, i) => row(`폴더 ${i}`))]
  const first = await observe()
  const names = labels(first, 'elements')
  assert.deepEqual([names.length, first.truncated], [30, true])
  assert.deepEqual(names.slice(27), ['도구 27', '폴더 0', '폴더 1'], '목록 항목을 넣되 버튼을 많이 밀어내지 않는다')

  driver.nodes = [...toolbar, row('안의 파일')]
  const opened = await observe()
  assert.ok(labels(opened, 'changes').includes('안의 파일'))
  assert.equal((opened.removed as string[]).length, 2)
  assert.equal((await observe()).note, SAME_ELEMENTS)
})

test('화면에 남아 있는 요소를 없어졌다고 알리지 않는다', async () => {
  const { driver, observe } = setup()
  driver.nodes = toolbar
  await observe()
  driver.nodes = [button('새 단추'), ...toolbar]
  const next = await observe()
  assert.deepEqual([labels(next, 'changes'), next.removed], [['새 단추'], []])

  driver.nodes = [button('새 단추'), ...toolbar.with(59, { ...toolbar[59]!, enabled: false })]
  assert.deepEqual(labels(await observe(), 'changes'), ['도구 59'], '보내지 않은 요소의 변화도 알린다')
})

test('목록이 걸러져 남은 항목은 전부터 있었어도 모델에 알린다', async () => {
  const { driver, observe } = setup()
  driver.nodes = [...toolbar, ...Array.from({ length: 40 }, (_, i) => row(`폴더 ${i}`))]
  await observe()
  // 도구 모음도 함께 바뀌어 빈자리를 채운다
  driver.nodes = [...toolbar, ...Array.from({ length: 16 }, (_, i) => button(`검색 도구 ${i}`)), row('폴더 30')]
  assert.ok(labels(await observe(), 'changes').includes('폴더 30'))
})

test('자리가 모자라면 이름 없는 요소와 쓸 수 없는 요소부터 뺀다', async () => {
  const { driver, observe } = setup({ maxElements: 2 })
  driver.nodes = [button(''), button('꺼짐', { enabled: false }), button('1'), button('2')]
  assert.deepEqual(labels(await observe(), 'elements'), ['1', '2'])
})

test('행 안의 칸이 행과 함께 바뀌어도 마지막 행까지 보낸다', async () => {
  const { driver, observe } = setup({ maxElements: 50 })
  const files = (from: number) =>
    Array.from({ length: 31 }, (_, i) => `보고서_${from + i}.txt`).flatMap((name) => [
      button(name, { role: 'option', value: name }),
      button('이름', { role: 'textfield', value: name, inRow: true }),
      button('수정한 날짜', { role: 'textfield', value: `${name}의 날짜`, inRow: true }),
    ])
  driver.nodes = [...toolbar, ...files(1000)]
  await observe()
  driver.nodes = [...toolbar, ...files(2000)]
  const scrolled = await observe()
  const rows = (scrolled.elements as Element[]).filter((e) => e.role === 'option')
  assert.deepEqual([rows.length, rows.at(-1)?.label, scrolled.truncated], [31, '보고서_2030.txt', true])
})

test('컨텍스트 사용량은 실행마다 따로 센다', () => {
  const metrics = new ContextMetrics()
  metrics.answered('a', 100)
  metrics.answered('a', 300)
  metrics.pruned('a', [{ hadImage: true }, { hadImage: false }])
  metrics.compacted('a')
  assert.deepEqual(metrics.of('a'), {
    ...{ requests: 2, inputTokens: 400, peakInputTokens: 300 },
    ...{ pruned: 2, prunedImages: 1, compactions: 1 },
  })
  assert.equal(metrics.of('b').requests, 0)
})
