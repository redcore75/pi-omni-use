import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repairAct, repairPlan, repairVerdict } from '../../src/pi-adapter/repair.ts'

const base = { action: 'type', observationId: 'obs-1', text: '가' }

test('요소 ID를 다른 이름으로 보냈고 하나뿐이면 elementId로 본다', () => {
  for (const name of ['targetElementId', 'target_elementId', 'targetIdSide', 'type']) {
    assert.equal((repairAct({ ...base, [name]: 'e2' }) as typeof base & { elementId: string }).elementId, 'e2', name)
  }
})

test('뜻이 하나로 정해지지 않으면 고치지 않는다', () => {
  const same = (args: object) => assert.deepEqual(repairAct(args), args)
  same({ ...base, a: 'e2', b: 'e3' })
  same({ ...base, a: 'e2, 가' })
  same({ ...base, elementId: 'e1', a: 'e2' })
  same({ action: 'click', box: [0, 0, 1, 1], a: 'e2' })
  same({ action: 'drag', elementId: 'e1', to: 'e2' })
  // 아는 인수에 든 값은 옮기지 않는다
  same({ ...base, text: 'e2' })
  same({ ...base, windowId: 'e2' })
})

test('action 안에 통째로 넣은 인수를 꺼내고, 바깥과 다르면 거절한다', () => {
  const nested = { action: { type: 'type', elementId: 'e2', text: '가' }, observationId: 'obs-1' }
  assert.deepEqual(repairAct(nested), { ...base, elementId: 'e2' })
  const why = /action must be plain text/
  assert.throws(() => repairAct({ ...nested, elementId: 'e3' }), why)
  assert.throws(() => repairAct({ action: { type: 'e2' }, text: '가' }), why)
  assert.throws(() => repairAct({ action: {}, open_app: true }), why)
})

test('키를 여러 개 이어 붙이면 하나씩 보내라고 알린다', () => {
  for (const keys of ['primary+a,backspace', 'backspace+backspace', 'backspace**\\n**backspace']) {
    assert.throws(() => repairAct({ action: 'key', keys }), /one key or one shortcut/, keys)
  }
  // 허용하지 않는 키는 잘못된 호출이 아니라 정책이 거절한다
  for (const keys of ['primary+shift+z', 'Enter', 'alt+f4', '*', '+', '=', '', 'page down', 'primary+,']) {
    assert.deepEqual(repairAct({ action: 'key', keys }), { action: 'key', keys })
  }
  assert.deepEqual(repairAct({ action: 'key', keys: 'shift + tab' }), { action: 'key', keys: 'shift+tab' })
  assert.deepEqual(repairAct({ action: 'key', keys: ' ' }), { action: 'key', keys: 'space' })
})

test('우선순위와 심각도를 허용하는 값으로 바꾼다', () => {
  assert.deepEqual(repairPlan({ action: 'add_case', priority: 4 }), { action: 'add_case', priority: 3 })
  assert.deepEqual(repairPlan({ action: 'add_case', priority: 0 }), { action: 'add_case', priority: 0 })
  const severity = (value: string) => repairVerdict({ verdict: 'FAIL', severity: value }) as object
  assert.deepEqual(severity('critical'), { verdict: 'FAIL', severity: 'HIGH' })
  assert.deepEqual(severity('low'), { verdict: 'FAIL', severity: 'LOW' })
  assert.deepEqual(severity('ERROR'), { verdict: 'FAIL' })
})
