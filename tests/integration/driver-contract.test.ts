import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentDesktopDriver } from '../../src/adapters/drivers/agent-desktop.ts'
import type { ActionRequest, DesktopDriver } from '../../src/core/ports.ts'
import { MockDriver } from '../fixtures/mock-driver.ts'

const options = { deadlineMs: 10_000 }
const act = { ...options, requestId: 'r', physicalInput: false }

/** 어댑터를 실제 드라이버와 같은 응답 형식의 가짜 프로세스에 연결한다. 실제 화면 시험(T02)은 따로 한다 */
function adapter(t: TestContext): DesktopDriver {
  const dir = mkdtempSync(join(tmpdir(), 'omni-contract-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const gone = { ok: false, error: { code: 'WINDOW_NOT_FOUND', disposition: { delivery: 'not_delivered' } } }
  const reply = { 'list-windows': { ok: true, data: [] }, snapshot: gone, screenshot: gone, '*': gone }
  return new AgentDesktopDriver({
    command: process.execPath,
    prefix: [fileURLToPath(new URL('../fixtures/fake-agent-desktop.mjs', import.meta.url))],
    home: dir,
    platform: 'win32',
    env: { ...process.env, FAKE_LOG: join(dir, 'log'), FAKE_REPLY: JSON.stringify(reply) },
    targets: [{ id: 'app', kind: 'desktop', app: { windows: { path: 'C:\\memo.exe' } } }],
    capturePath: () => join(dir, 'c.png'),
    imageSize: async () => ({ widthPx: 1, heightPx: 1 }),
    screenLock: async () => 'unlocked',
  })
}

const drivers: [string, (t: TestContext) => DesktopDriver][] = [
  ['모의 드라이버', () => new MockDriver()],
  ['agent-desktop 어댑터', adapter],
]
for (const [name, create] of drivers) {
  test(`T02 계약: ${name}`, async (t) => {
    const driver = create(t)
    // 조회 실패는 빈 결과로 바꾸지 않고 던진다
    await assert.rejects(driver.getTree('없는 창', options))
    await assert.rejects(driver.capture('없는 창', options))
    // 실제 입력이 필요한 조작은 허용 없이 보내지 않는다
    const at = { ref: 'x' }
    const physical: ActionRequest[] = [
      { kind: 'drag', from: at, to: at },
      { kind: 'double_click', at },
      { kind: 'focus_window' },
    ]
    for (const request of physical) {
      const result = await driver.act('w1', request, act)
      assert.deepEqual([result.delivery, result.errorCode], ['not_sent', 'PHYSICAL_INPUT_REQUIRED'], request.kind)
    }
    // 조작은 던지지 않고 전달 상태를 돌려준다
    const states = ['not_sent', 'verified', 'unverified', 'uncertain']
    assert.ok(states.includes((await driver.act('w1', { kind: 'click', at }, act)).delivery))
    assert.ok(states.includes((await driver.openApp('app', act)).delivery))
    assert.ok(['released', 'unsupported'].includes(await driver.releaseAll(options)))
  })
}
