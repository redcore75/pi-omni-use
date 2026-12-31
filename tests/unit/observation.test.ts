import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Element } from '../../src/core/context/delta-snapshot.ts'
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
