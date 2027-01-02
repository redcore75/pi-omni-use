import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent'
import { type RunHooks, wireEvents } from '../../src/pi-adapter/events.ts'
import { registerTools, TOOL_NAMES, type ToolHandlers } from '../../src/pi-adapter/tools.ts'
import { type PiHarness, startPi } from './pi-harness.ts'

const extensionPath = fileURLToPath(new URL('../../src/extension.ts', import.meta.url))

const idle: RunHooks = {
  restrictsTools: () => false,
  reserveContinuation: async () => ({ allowed: false }),
  recordSettled: async () => {},
  modelFailed: () => true,
  modelRetried: () => {},
  modelAnswered: () => {},
  modelAsked: () => {},
  modelDone: () => {},
}

async function start(t: TestContext, options: Parameters<typeof startPi>[0]): Promise<PiHarness> {
  const pi = await startPi(options)
  t.after(() => {
    pi.dispose()
    assert.deepEqual(pi.runtimeErrors, [])
  })
  assert.deepEqual(pi.loadErrors, [])
  return pi
}

function stubHandlers(log: string[] = [], delayMs = 0): ToolHandlers {
  const run = (name: string) => async (args: object) => {
    log.push(`${name}:start`)
    if (delayMs) await new Promise((done) => setTimeout(done, delayMs))
    log.push(`${name}:end`)
    return { text: JSON.stringify({ ok: true, name, args }) }
  }
  return {
    cu_observe: run('cu_observe'),
    cu_act: run('cu_act'),
    cu_wait: run('cu_wait'),
    cu_note: run('cu_note'),
    cu_finish: run('cu_finish'),
    cu_docs: run('cu_docs'),
    cu_plan: run('cu_plan'),
    cu_verdict: run('cu_verdict'),
  }
}

/** 등록만 하면 꺼져 있으므로 시험에서 켠다 */
const withTools =
  (hooks: RunHooks, handlers: ToolHandlers, more?: (pi: ExtensionAPI) => void): ExtensionFactory =>
  (pi) => {
    registerTools(pi, handlers)
    wireEvents(pi, hooks)
    pi.on('session_start', () => pi.setActiveTools([...TOOL_NAMES]))
    more?.(pi)
  }

const requestText = (context: unknown) => JSON.stringify(context)

test('T01 배포할 확장 파일이 실제 Pi에 오류 없이 로드된다', async (t) => {
  const pi = await start(t, { extensionPaths: [extensionPath], responses: [fauxAssistantMessage('안녕')] })
  await pi.session.prompt('인사')
  assert.equal(pi.faux.state.callCount, 1)
})

test('실행 전에는 cu_ 도구가 모델에 선언되지 않는다', async (t) => {
  const pi = await start(t, { extension: (api) => registerTools(api, stubHandlers()) })
  const all = pi.session.getAllTools().map((tool) => tool.name)
  for (const name of TOOL_NAMES) {
    assert.ok(all.includes(name), `${name} 등록 안 됨`)
    assert.ok(!pi.session.getActiveToolNames().includes(name), `${name}이 켜져 있음`)
  }
})

test('도구 한 번의 이벤트 순서가 문서와 같다', async (t) => {
  const seen: string[] = []
  const pi = await start(t, {
    responses: [fauxAssistantMessage(fauxToolCall('cu_observe', { targetId: 'app' })), fauxAssistantMessage('끝')],
    extension: withTools({ ...idle, restrictsTools: () => true }, stubHandlers(), (api) => {
      api.on('agent_start', () => void seen.push('agent_start'))
      api.on('turn_start', () => void seen.push('turn_start'))
      api.on('tool_call', () => void seen.push('tool_call'))
      api.on('tool_result', () => void seen.push('tool_result'))
      api.on('tool_execution_end', () => void seen.push('tool_execution_end'))
      api.on('turn_end', () => void seen.push('turn_end'))
      api.on('agent_end', () => void seen.push('agent_end'))
      api.on('agent_before_settle', () => void seen.push('agent_before_settle'))
      api.on('agent_settled', () => void seen.push('agent_settled'))
    }),
  })
  await pi.session.prompt('관측')
  assert.deepEqual(seen, [
    'agent_start',
    ...['turn_start', 'tool_call', 'tool_result', 'tool_execution_end', 'turn_end'],
    ...['turn_start', 'turn_end'],
    ...['agent_end', 'agent_before_settle', 'agent_settled'],
  ])
})

test('목표가 남으면 한 번만 이어 가고 한 번만 최종 정지한다', async (t) => {
  let asked = 0
  const settled: boolean[] = []
  let second = ''
  const pi = await start(t, {
    responses: [
      fauxAssistantMessage('여기까지'),
      (context) => {
        second = requestText(context)
        return fauxAssistantMessage('이어서 끝냄')
      },
      fauxAssistantMessage('호출되면 안 됨'),
    ],
    extension: withTools(
      {
        ...idle,
        restrictsTools: () => true,
        reserveContinuation: async () =>
          ++asked === 1 ? { allowed: true, instruction: '남은 단계: 저장' } : { allowed: false },
        recordSettled: async (aborted) => void settled.push(aborted),
      },
      stubHandlers(),
    ),
  })
  await pi.session.prompt('작업')
  assert.equal(pi.faux.state.callCount, 2)
  assert.equal(asked, 2)
  assert.match(second, /남은 단계: 저장/)
  assert.deepEqual(settled, [false])
})

test('T11 사용자가 중단하면 이어 가기를 묻지 않고 aborted로 끝난다', async (t) => {
  let asked = 0
  const settled: boolean[] = []
  const pi = await start(t, {
    tokensPerSecond: 20,
    responses: [fauxAssistantMessage('긴 답변 '.repeat(200)), fauxAssistantMessage('호출되면 안 됨')],
    extension: withTools(
      {
        ...idle,
        restrictsTools: () => true,
        reserveContinuation: async () => {
          asked++
          return { allowed: true, instruction: '계속' }
        },
        recordSettled: async (aborted) => void settled.push(aborted),
      },
      stubHandlers(),
    ),
  })
  const streaming = new Promise<void>((resolve) => {
    pi.session.subscribe((event) => event.type === 'message_update' && resolve())
  })
  const run = pi.session.prompt('작업')
  await streaming
  await pi.session.abort()
  await run
  assert.equal(asked, 0)
  assert.equal(pi.faux.state.callCount, 1)
  assert.deepEqual(settled, [true])
})

test('실행 중에는 다른 도구가 실행되지 않고 오류 결과로 관측된다', async (t) => {
  let executed = 0
  const ended: [string, boolean][] = []
  const pi = await start(t, {
    responses: [fauxAssistantMessage(fauxToolCall('other', {})), fauxAssistantMessage('끝')],
    extension: withTools({ ...idle, restrictsTools: () => true }, stubHandlers(), (api) => {
      api.registerTool({
        name: 'other',
        label: 'other',
        description: 'other',
        parameters: { type: 'object', properties: {} } as never,
        execute: async () => {
          executed++
          return { content: [], details: {} }
        },
      })
      api.on('session_start', () => api.setActiveTools([...TOOL_NAMES, 'other']))
      api.on('tool_execution_end', (event) => void ended.push([event.toolName, event.isError]))
    }),
  })
  await pi.session.prompt('작업')
  assert.equal(executed, 0)
  assert.deepEqual(ended, [['other', true]])
})

test('한 응답의 조작 두 개는 겹치지 않고 순서대로 실행된다', async (t) => {
  const log: string[] = []
  const pi = await start(t, {
    responses: [
      fauxAssistantMessage([
        fauxToolCall('cu_act', { action: 'click', observationId: 'o', elementId: 'e1' }),
        fauxToolCall('cu_observe', { targetId: 'app' }),
      ]),
      fauxAssistantMessage('끝'),
    ],
    extension: withTools({ ...idle, restrictsTools: () => true }, stubHandlers(log, 20)),
  })
  await pi.session.prompt('작업')
  assert.deepEqual(log, ['cu_act:start', 'cu_act:end', 'cu_observe:start', 'cu_observe:end'])
})

test('스키마에 없는 action은 실행되지 않는다', async (t) => {
  const log: string[] = []
  const pi = await start(t, {
    responses: [fauxAssistantMessage(fauxToolCall('cu_act', { action: 'shell' })), fauxAssistantMessage('끝')],
    extension: withTools({ ...idle, restrictsTools: () => true }, stubHandlers(log)),
  })
  await pi.session.prompt('작업')
  assert.deepEqual(log, [])
})

test('turn_end의 context_edit는 다음 요청에서 이전 결과를 바꾸고 원본 기록은 남긴다', async (t) => {
  let edited = false
  let last = ''
  const pi = await start(t, {
    responses: [
      fauxAssistantMessage([fauxText('볼게요'), fauxToolCall('cu_observe', { targetId: 'ORIGINAL' })]),
      (context) => {
        last = requestText(context)
        return fauxAssistantMessage('끝')
      },
    ],
    extension: withTools({ ...idle, restrictsTools: () => true }, stubHandlers(), (api) => {
      api.on('turn_end', (event) => {
        const targetId = event.toolResultEntryIds[0]
        if (!targetId || edited) return
        edited = true
        return {
          entries: [...event.entries, { type: 'context_edit', targetId, replacement: { content: '[정리됨 obs-1]' } }],
        }
      })
    }),
  })
  await pi.session.prompt('작업')
  assert.match(last, /정리됨 obs-1/)
  assert.doesNotMatch(last, /\\"name\\":\\"cu_observe\\"/)
  assert.match(JSON.stringify(pi.session.sessionManager.getEntries()), /ORIGINAL/)
})
