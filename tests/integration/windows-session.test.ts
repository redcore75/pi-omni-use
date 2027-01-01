import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sessionReader, windowsSession } from '../../src/adapters/windows/session.ts'

const script = fileURLToPath(new URL('../fixtures/fake-screen-lock.mjs', import.meta.url))

function fake(t: TestContext, ...answers: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'omni 잠금 '))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const log = join(dir, 'log')
  const { lock: read, pointer } = sessionReader(process.execPath, [script, log, ...answers])
  return { read, pointer, starts: () => readFileSync(log, 'utf8').trim().split('\n').length }
}

test('T07 잠금은 물을 때마다 새로 읽고 보조 프로세스는 하나만 쓴다', async (t) => {
  const { read, starts } = fake(t, 'unlocked', 'locked', '이상한 답')
  assert.deepEqual([await read(4000), await read(4000), await read(4000)], ['unlocked', 'locked', 'unknown'])
  assert.deepEqual(await Promise.all([read(4000), read(4000)]), ['unlocked', 'unlocked'])
  assert.equal(starts(), 1)
})

test('T07 답이 없거나 다른 요청의 답이거나 프로세스가 끝나면 unknown이고 다음에 다시 띄운다', async (t) => {
  await Promise.all(
    ['silent', 'stale', 'exit'].map(async (answer) => {
      const { read, starts } = fake(t, 'unlocked', answer)
      assert.equal(await read(4000), 'unlocked', answer)
      assert.equal(await read(500), 'unknown', answer)
      assert.equal(await read(4000), 'unlocked', answer)
      assert.equal(starts(), 2, answer)
    }),
  )
  assert.equal(await sessionReader(join(tmpdir(), '없는 프로그램'), []).lock(1000), 'unknown')
})

test('T27-07 마우스 위치도 같은 프로세스에 묻고, 답이 이상하면 실패한다', async (t) => {
  const { pointer, starts } = fake(t, '-5 30', 'unknown', 'silent')
  assert.deepEqual(await pointer(4000), { x: -5, y: 30 })
  await assert.rejects(pointer(4000))
  await assert.rejects(pointer(300))
  assert.equal(starts(), 1)
})

test('T07 실제 보조 프로세스가 이 PC의 잠금 상태를 읽는다', { skip: process.platform !== 'win32' }, async () => {
  const { lock: read, pointer } = windowsSession(process.env)
  assert.equal(windowsSession(process.env).lock, read)
  assert.ok(Number.isInteger((await pointer(4000)).x))
  assert.match(await read(4000), /^(un)?locked$/)
  const from = performance.now()
  assert.match(await read(4000), /^(un)?locked$/)
  assert.ok(performance.now() - from < 500, '두 번째부터는 다시 띄우지 않는다')
})
