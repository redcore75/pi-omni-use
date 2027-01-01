import assert from 'node:assert/strict'
import { test } from 'node:test'
import { covers } from '../../src/adapters/macos/windows.ts'

test('앞에 있는 창이 그 지점을 덮을 때만 덮인 것으로 본다', () => {
  const at = { x: 50, y: 50 }
  const window = (more: object = {}) => ({
    ...{ layer: 0, alpha: 1, shared: true, x: 0, y: 0, width: 100, height: 100 },
    ...more,
  })
  assert.equal(covers([], at), false)
  assert.equal(covers([window()], at), true)
  assert.equal(covers([window({ layer: 3 })], at), true, '항상 위에 두는 창')
  assert.equal(covers([window({ x: 60 })], at), false)
  assert.equal(covers([window({ alpha: 0 })], at), false)
  assert.equal(covers([window({ shared: false })], at), false, '제품의 빨간 표시')
  assert.equal(covers([window({ layer: 20 })], at), false, 'Dock의 투명한 창')
})
