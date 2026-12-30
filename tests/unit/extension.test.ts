import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import extension from '../../src/extension.ts'

test('빈 확장은 Pi에 아무것도 등록하지 않는다', () => {
  const used: string[] = []
  const pi = new Proxy({} as ExtensionAPI, {
    get(_target, name) {
      used.push(String(name))
      return () => undefined
    },
  })

  extension(pi)

  assert.deepEqual(used, [])
})
