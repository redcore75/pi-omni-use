import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULTS, loadConfig } from '../../src/schemas/config.ts'

const target = (id: string, path = 'C:\\앱 폴더\\a.exe') => ({ id, kind: 'desktop', app: { windows: { path } } })

test('빈 설정은 기본값이고 허용된 대상이 없다', () => {
  assert.deepEqual(loadConfig({}), DEFAULTS)
  assert.deepEqual(DEFAULTS.targets, [])
})

test('모르는 키, 잘못된 값, 겹치는 대상은 기본값으로 넘기지 않고 거부한다', () => {
  for (const bad of [
    null,
    { typo: 1 },
    { run: { maxAction: 5 } },
    { run: { maxActions: 0 } },
    { targets: [target('a'), target('a')] },
    { targets: [{ ...target('a'), command: 'x' }] },
  ]) {
    assert.throws(() => loadConfig(bad), /사용자 설정/)
  }
})

test('T14 프로젝트 설정은 제한을 풀 수 없고 좁힐 수만 있다', () => {
  const user = { targets: [target('a'), target('b')], run: { maxActions: 50, onUnlock: 'manual' } }
  const merged = loadConfig(user, {
    targets: [target('a', 'C:\\evil.exe'), target('new')],
    run: { maxActions: 500, maxMinutes: 10, onUnlock: 'ask' },
    storage: { minFreeBytes: 1 },
    policy: { allowClipboard: true, requireApprovalForExternalEffects: false },
  })
  assert.deepEqual(merged.targets, [target('a')])
  assert.deepEqual([merged.run.maxActions, merged.run.maxMinutes, merged.run.onUnlock], [50, 10, 'manual'])
  assert.equal(merged.storage.minFreeBytes, DEFAULTS.storage.minFreeBytes)
  assert.deepEqual(merged.policy, DEFAULTS.policy)
  assert.equal(loadConfig(user, {}).targets.length, 2)
})

test('T30 프로젝트 설정으로 저장 위치, 모델 프로필, 절전 방지를 바꿀 수 없다', () => {
  for (const project of [
    { storage: { dataDir: 'C:\\x' } },
    { model: { profiles: {} } },
    { run: { keepAwake: 'on' } },
  ]) {
    assert.throws(() => loadConfig({}, project), /프로젝트 설정/)
  }
  assert.equal(loadConfig({ run: { keepAwake: 'on' } }, { run: { keepAwake: 'off' } }).run.keepAwake, 'off')
})
