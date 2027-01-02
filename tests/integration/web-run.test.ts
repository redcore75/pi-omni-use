import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { findBrowser } from '../../src/adapters/browser/launcher.ts'
import { assemble } from '../../src/extension.ts'
import type { Session } from '../../src/pi-adapter/session.ts'
import { MockDriver } from '../fixtures/mock-driver.ts'
import { webSite } from '../fixtures/web-site.ts'
import { startPi } from './pi-harness.ts'

const skip = findBrowser(['chrome', 'edge']) ? false : '설치된 Chrome이나 Edge가 없음'
const HEADLESS = process.env.OMNI_TEST_BROWSER_ARGS?.split(' ') ?? ['--headless=new']

test('웹 대상을 /cu-start부터 조작과 오류 보고까지 실제 Pi와 브라우저로 실행한다', { skip }, async (t) => {
  const site = await webSite(t)
  const appDir = mkdtempSync(join(tmpdir(), 'omni 웹실행 '))
  const targets = [
    { id: 'shop', kind: 'web', url: site.url },
    { id: 'bad', kind: 'web', url: `${site.url}/errors` },
  ]
  writeFileSync(join(appDir, 'config.json'), JSON.stringify({ targets, storage: { minFreeBytes: 1 } }))
  const results: string[] = []
  const last = (context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]) => {
    const texts = context.messages.flatMap((m) => (m.role === 'toolResult' ? m.content : []))
    const text = texts.flatMap((c) => (c.type === 'text' ? [c.text] : [])).at(-1) ?? '{}'
    results.push(text)
    return JSON.parse(text)
  }
  const responses: FauxResponseStep[] = [
    fauxAssistantMessage(fauxToolCall('cu_observe', { targetId: 'shop' })),
    (context) => {
      const seen = last(context)
      const elementId = seen.elements.find((e: { label: string }) => e.label === '담기').id
      const args = { action: 'click', observationId: seen.observationId, elementId }
      return fauxAssistantMessage(fauxToolCall('cu_act', args))
    },
    (context) => {
      last(context)
      const args = { targetId: 'bad', mode: 'web_debug', reason: '오류 확인' }
      return fauxAssistantMessage(fauxToolCall('cu_observe', args))
    },
    (context) => {
      last(context)
      return fauxAssistantMessage(fauxToolCall('cu_wait', { condition: 'duration', timeoutMs: 800 }))
    },
    (context) => {
      last(context)
      return fauxAssistantMessage(fauxToolCall('cu_finish', { reason: '끝', evidenceIds: [] }))
    },
    fauxAssistantMessage('끝'),
  ]
  const asked: string[] = []
  const desktop = new MockDriver()
  let session: Session | undefined
  const pi = await startPi({
    responses,
    extension: (api) => {
      session = assemble(api, { appDir, driver: desktop, browser: { extraArgs: HEADLESS } })
    },
    ui: {
      confirm: async (title) => (asked.push(title), true),
      select: async (_title, options) => options[0],
      input: async () => undefined,
      notify: () => {},
      setStatus: () => {},
    },
  })
  t.after(async () => {
    await pi.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    pi.dispose()
    rmSync(appDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })
  const settled = new Promise<void>((resolve) =>
    pi.session.subscribe((event) => void (event.type === 'agent_settled' && resolve())),
  )
  await pi.session.prompt('/cu-start 상품 담기')
  await settled
  const run = session!.store().latestRun()!
  assert.equal(run.state, 'COMPLETED', results.join('\n'))
  assert.deepEqual(asked, ['Computer Use를 시작할까요?', '페이지를 열었습니다. 진행할까요?', '작업이 끝났나요?'])
  assert.match(results[1]!, /"ok":true[\s\S]*개수 1/)
  const errors = session!.store().webErrors(run.runId)
  assert.ok(new Set(errors.map((e) => e.kind)).size >= 5, JSON.stringify(errors))
  const told = results.join('\n')
  assert.match(told, /webErrors/)
  // 비밀값은 모델, DB, 로그 어디에도 없다
  const db = readFileSync(join(appDir, 'state.db')).toString('latin1')
  for (const place of [told, db]) assert.doesNotMatch(place, /SECRET/)
  // 데스크톱에는 아무것도 보내지 않았다
  assert.equal(desktop.sent.length, 0)
  assert.deepEqual(pi.runtimeErrors, [])
})
