import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { assemble } from '../../src/extension.ts'
import type { Session } from '../../src/pi-adapter/session.ts'
import { webSite } from '../fixtures/web-site.ts'
import { startPi } from '../integration/pi-harness.ts'

// 이미지 안에서만 실행한다(npm run test:docker). 실제 드라이버와 창 있는 브라우저를 쓴다
const skip = process.env.PI_OMNI_USE_ENVIRONMENT !== 'docker' && 'Docker 이미지 안에서만 실행'

const read = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}
const link = (path: string) => {
  try {
    return readlinkSync(path)
  } catch {
    return ''
  }
}

test('컨테이너에서 브라우저 샌드박스를 켠 채 페이지와 브라우저 창을 다룬다', { skip }, async (t) => {
  assert.notEqual(process.getuid?.(), 0)
  assert.match(read('/proc/self/status'), /CapEff:\s0+\n/)
  const site = await webSite(t)
  const appDir = mkdtempSync(join(tmpdir(), 'omni-'))
  const targets = [{ id: 'shop', kind: 'web', url: site.url }]
  writeFileSync(join(appDir, 'config.json'), JSON.stringify({ targets, storage: { minFreeBytes: 1 } }))
  const seen: string[] = []
  const last = (context: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]) => {
    const texts = context.messages.flatMap((m) => (m.role === 'toolResult' ? m.content : []))
    seen.push(texts.flatMap((c) => (c.type === 'text' ? [c.text] : [])).at(-1) ?? '')
    return JSON.parse(seen.at(-1)!)
  }
  let sandbox: { user: string; seccomp: string; args: string }[] = []
  const responses: FauxResponseStep[] = [
    fauxAssistantMessage(fauxToolCall('cu_observe', { targetId: 'shop' })),
    (context) => {
      const page = last(context)
      sandbox = readdirSync('/proc')
        .filter((pid) => /^\d+$/.test(pid))
        .map((pid) => ({
          user: link(`/proc/${pid}/ns/user`),
          seccomp: /Seccomp:\s(\d)/.exec(read(`/proc/${pid}/status`))?.[1] ?? '',
          args: read(`/proc/${pid}/cmdline`).replaceAll('\0', ' '),
        }))
        .filter((p) => p.args.includes('chrome'))
      const elementId = page.elements.find((e: { label: string }) => e.label === '담기').id
      const args = { action: 'click', observationId: page.observationId, elementId }
      return fauxAssistantMessage(fauxToolCall('cu_act', args))
    },
    (context) => {
      last(context)
      return fauxAssistantMessage(fauxToolCall('cu_observe', { targetId: 'shop' }))
    },
    (context) => {
      const { observationId } = last(context)
      const browser = JSON.parse(seen[0]!).otherWindows?.[0]?.id ?? 'none'
      return fauxAssistantMessage(fauxToolCall('cu_act', { action: 'focus_window', observationId, windowId: browser }))
    },
    (context) => {
      last(context)
      return fauxAssistantMessage(fauxToolCall('cu_finish', { reason: '끝', evidenceIds: [] }))
    },
    fauxAssistantMessage('끝'),
  ]
  const asked: string[] = []
  let session: Session | undefined
  const pi = await startPi({
    responses,
    extension: (api) => {
      session = assemble(api, { appDir })
    },
    ui: {
      confirm: async (title, message) => (asked.push(`${title}\n${message}`), true),
      select: async (_title, options) => options[0],
      input: async () => undefined,
      notify: (message) => void seen.push(message),
      setStatus: () => {},
    },
  })
  t.after(async () => {
    await pi.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    pi.dispose()
  })
  const settled = new Promise<void>((resolve) =>
    pi.session.subscribe((event) => void (event.type === 'agent_settled' && resolve())),
  )
  await pi.session.prompt('/cu-start 상품 담기')
  await settled
  const run = session!.store().latestRun()
  assert.equal(run?.state, 'COMPLETED', seen.join('\n'))
  assert.equal(run.environment, 'docker')
  assert.match(asked[0]!, /환경: Docker[\s\S]*PC의 절전 설정을 확인/)
  // 절전을 막을지 묻지 않는다
  assert.ok(!asked.some((a) => a.includes('잠들지 않게')))
  assert.match(seen[1]!, /"ok":true[\s\S]*개수 1/)
  // 브라우저 창은 이름으로 구분되고, 골라야만 앞으로 나온다
  assert.match(seen[0]!, /Browser window: /)
  assert.match(seen[3]!, /"ok":true[\s\S]*Browser window: /)
  // 페이지를 그리는 프로세스는 다른 사용자 네임스페이스에서 시스템 호출이 걸러진 채 실행된다
  const renderers = sandbox.filter((p) => p.args.includes('--type=renderer'))
  assert.ok(renderers.length > 0)
  for (const p of renderers) {
    assert.notEqual(p.user, link('/proc/self/ns/user'))
    assert.equal(p.seccomp, '2')
  }
  assert.ok(sandbox.every((p) => !p.args.includes('no-sandbox')))
})
