import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import extension, { assemble } from '../../src/extension.ts'
import { TOOL_NAMES } from '../../src/pi-adapter/tools.ts'

interface Registered {
  name: string
  defaultActive?: boolean
  exposure?: string
  executionMode?: string
}

function record() {
  const tools: Registered[] = []
  const commands: string[] = []
  const events: string[] = []
  const pi = {
    on: (name: string) => events.push(name),
    registerCommand: (name: string) => commands.push(name),
    registerTool: (tool: Registered) => tools.push(tool),
  } as unknown as ExtensionAPI
  return { pi, tools, commands, events }
}

test('T01 검증하지 않은 Pi에서는 doctor만 쓸 수 있다', () => {
  const { pi, tools, commands, events } = record()
  assemble(pi, {}, '1.13.0')
  assert.deepEqual([tools, commands, events], [[], ['cu-doctor'], ['session_start']])
})

test('도구는 꺼진 채로, 다른 도구가 부르지 못하게, 순서대로 실행되게 등록된다', () => {
  const { pi, tools } = record()

  extension(pi)

  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...TOOL_NAMES, 'cu_docs', 'cu_plan', 'cu_verdict'],
  )
  for (const tool of tools) {
    assert.equal(tool.defaultActive, false)
    assert.equal(tool.exposure, 'model-only')
    assert.equal(tool.executionMode, 'sequential')
  }
})
