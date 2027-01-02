import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decide, type PolicyInput } from '../../src/core/policy.ts'
import { button } from '../fixtures/mock-driver.ts'

const verdict = (input: Partial<PolicyInput>) =>
  decide({
    args: { action: 'click' },
    nodes: [button('열기')],
    sensitiveTarget: false,
    browserUi: false,
    allowClipboard: false,
    ...input,
  }).kind

test('이름이 분명하고 위험하지 않은 요소만 바로 허용한다', () => {
  assert.equal(verdict({}), 'allow')
  for (const name of ['결제하기', '보내기', '모두 삭제', 'Delete', 'Send now', '', ' ']) {
    assert.equal(verdict({ nodes: [button(name)] }), 'approve', name)
  }
  assert.equal(verdict({ args: { action: 'click', box: [0, 0, 1, 1] }, nodes: [] }), 'approve')
  assert.equal(verdict({ sensitiveTarget: true }), 'approve')
  assert.equal(verdict({ args: { action: 'type', text: '한 줄' } }), 'allow')
  assert.equal(verdict({ args: { action: 'type', text: '두\n줄' } }), 'approve')
})

test('암호 입력란과 허용 목록에 없는 키는 거부한다', () => {
  assert.equal(verdict({ nodes: [button('암호', { secure: true })] }), 'deny')
  const key = (keys: string, allowClipboard = false) =>
    verdict({ args: { action: 'key', keys }, nodes: [], allowClipboard })
  for (const keys of ['alt+f4', 'win+r', 'primary+alt+delete', 'primary+v', '', 'primary+w']) {
    assert.equal(key(keys), 'deny', keys)
  }
  assert.equal(key('primary+v', true), 'allow')
  assert.equal(key('Primary+S'), 'allow')
  assert.equal(key('enter'), 'approve')
  // 버튼에 포커스가 있으면 누르기와 같다
  assert.equal(key('Space'), 'approve')
  assert.equal(verdict({ args: { action: 'key', keys: 'space' }, nodes: [button('주문 결제')] }), 'approve')
})
