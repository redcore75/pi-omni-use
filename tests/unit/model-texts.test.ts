import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { AT_END, INTERRUPTED, NO_CHANGE, NOT_MOVED, SELECTED } from '../../src/core/controller.ts'
import { NEXT } from '../../src/core/errors.ts'
import { SAME_ELEMENTS } from '../../src/core/observation.ts'
import { KEYS } from '../../src/core/policy.ts'
import { resumeMessage, startMessage, testMessage } from '../../src/pi-adapter/prompts.ts'
import { PLAN_TOOLS, registerTools, TEST_TOOLS, TOOL_NAMES, type ToolHandlers } from '../../src/pi-adapter/tools.ts'
import { ActParams } from '../../src/schemas/tools.ts'
import { DESKTOP } from '../../src/workflows/guides/desktop.ts'
import { SYSTEM } from '../../src/workflows/guides/system.ts'
import { WEB } from '../../src/workflows/guides/web.ts'

const tools: { name: string; description: string; parameters: unknown }[] = []
const recorder = {
  registerTool: ({ name, description, parameters }: (typeof tools)[number]) =>
    void tools.push({ name, description, parameters }),
}
registerTools(recorder as unknown as ExtensionAPI, {} as ToolHandlers)
const sent = JSON.stringify(tools)

test('모델이 읽는 문구는 영어다(DEC-207)', () => {
  const texts = [
    sent,
    JSON.stringify(NEXT),
    SAME_ELEMENTS,
    NO_CHANGE,
    NOT_MOVED,
    SELECTED,
    AT_END,
    INTERRUPTED,
    startMessage('goal', 'app'),
    resumeMessage('{}'),
    startMessage('goal', 'app', undefined, ['shop']),
    testMessage('x'),
    WEB,
    DESKTOP,
    SYSTEM,
  ]
  for (const text of texts) assert.doesNotMatch(text, /[가-힣]/)
})

test('도구 설명은 모든 action과 허용하는 키를 알려 주고 약 1,500토큰을 넘지 않는다', () => {
  const act = tools.find((t) => t.name === 'cu_act')!.description
  for (const action of ActParams.properties.action.enum) assert.match(act, new RegExp(`\\b${action}\\b`))
  const keys = (ActParams.properties.keys as { description?: string }).description ?? ''
  for (const key of KEYS) assert.ok(keys.includes(key.split('+').at(-1)!), key)
  // 영어와 JSON은 대략 4글자가 1토큰이다
  for (const names of [TOOL_NAMES, PLAN_TOOLS, TEST_TOOLS] as readonly (readonly string[])[]) {
    const size = JSON.stringify(tools.filter((t) => names.includes(t.name))).length / 4
    assert.ok(size <= 1500, `${names.join()} 약 ${Math.round(size)}토큰`)
  }
})

test('T25 유형별 안내는 800토큰을 넘지 않는다', () => {
  for (const guide of [WEB, DESKTOP, SYSTEM]) assert.ok(guide.length / 4 <= 800)
})
