import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import type { NewAction, NewRun } from '../../src/core/run.ts'
import { SqliteStore } from '../../src/store/sqlite.ts'

const run = (runId = 'run-1', more: Partial<NewRun> = {}): NewRun => ({
  runId,
  goal: '메모 저장',
  targetId: 'app',
  configHash: 'h',
  environment: 'local',
  dataRoot: 'x',
  physicalInput: false,
  deadlineAt: 10_000,
  maxActions: 3,
  ...more,
})
const action = (n: number, more: Partial<NewAction> = {}): NewAction => ({
  actionId: `a-${n}`,
  requestId: `req-${n}`,
  runId: 'run-1',
  kind: 'click',
  target: { element: '저장' },
  fingerprint: 'same',
  ...more,
})

function open(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'omni 저장 '))
  const path = join(dir, 'state.db')
  const stores: SqliteStore[] = []
  const connect = () => {
    const store = new SqliteStore(path)
    stores.push(store)
    return store
  }
  t.after(() => {
    for (const store of stores) store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return { path, connect, store: connect() }
}

test('표에 없는 전이와 이미 바뀐 상태에서의 전이는 거부한다', (t) => {
  const { store } = open(t)
  store.createRun(run(), 0)
  assert.equal(store.transition('run-1', 'RUNNING', 'COMPLETED', 1), false)
  assert.equal(store.transition('run-1', 'RUNNING', 'PAUSED', 1, { reason: 'user' }), true)
  assert.equal(store.transition('run-1', 'RUNNING', 'PAUSED', 1), false)
  assert.equal(store.transition('run-1', 'PAUSED', 'CANCELLED', 1), true)
  assert.equal(store.transition('run-1', 'CANCELLED', 'RUNNING', 1), false)
  assert.deepEqual(store.openRuns(), [])
})

test('입력 lease는 한 실행만 갖고, 만료된 뒤 넘어가면 이전 epoch로 보낼 수 없다', (t) => {
  const { store, connect } = open(t)
  const other = connect()
  store.createRun(run('run-1'), 0)
  store.createRun(run('run-2'), 0)
  const first = store.acquireLease('run-1', 1, 0, 100)!
  assert.equal(other.acquireLease('run-2', 2, 50, 100), undefined)
  assert.equal(store.acquireLease('run-1', 1, 50, 100), first)
  assert.deepEqual(store.prepareAction(action(1), first, 60), { ok: true })
  assert.equal(other.acquireLease('run-2', 2, 200, 100), first + 1)
  assert.equal(store.markSent('a-1', first, 210), false)
})

test('T13 결과를 모르는 조작이 있으면 새 조작과 이어 가기를 막는다', (t) => {
  const { store } = open(t)
  store.createRun(run(), 0)
  const epoch = store.acquireLease('run-1', 1, 0, 1000)!
  assert.deepEqual(store.prepareAction(action(1), epoch, 1), { ok: true })
  assert.equal(store.markSent('a-1', epoch, 1), true)
  assert.equal(store.markSent('a-1', epoch, 1), false)
  assert.equal(store.settleAction('a-1', 'SENT', 'UNKNOWN', 2, { delivery: 'uncertain' }), true)
  assert.deepEqual(store.prepareAction(action(2), epoch, 3), { ok: false, code: 'DELIVERY_UNKNOWN' })
  assert.deepEqual(store.reserveContinuation('run-1', 3, { maxConsecutiveResumes: 5, maxNoProgress: 3 }), {
    allowed: false,
    reason: 'unknown_action',
  })
})

test('T16 조작 수와 기한에 도달하면 준비도 전송도 하지 않는다', (t) => {
  const { store } = open(t)
  store.createRun(run('run-1', { maxActions: 1, deadlineAt: 100 }), 0)
  const epoch = store.acquireLease('run-1', 1, 0, 1000)!
  assert.deepEqual(store.prepareAction(action(1), epoch, 1), { ok: true })
  assert.equal(store.markSent('a-1', epoch, 100), false)
  assert.deepEqual(store.prepareAction(action(2), epoch, 2), { ok: false, code: 'BUDGET_EXCEEDED' })
})

test('T10 진척 없는 이어 가기는 3번, 진척이 있으면 횟수를 되돌린다', (t) => {
  const { store } = open(t)
  store.createRun(run(), 0)
  const limits = { maxConsecutiveResumes: 5, maxNoProgress: 3 }
  const reserve = () => store.reserveContinuation('run-1', 1, limits).allowed
  assert.deepEqual([reserve(), reserve(), reserve(), reserve()], [true, true, true, false])
  const epoch = store.acquireLease('run-1', 1, 0, 1000)!
  store.prepareAction(action(1), epoch, 1)
  store.markSent('a-1', epoch, 1)
  store.settleAction('a-1', 'SENT', 'EXECUTED', 1, { delivery: 'verified' })
  store.settleAction('a-1', 'EXECUTED', 'VERIFIED', 1, { progress: true })
  assert.equal(reserve(), true)
})

test('T15 어느 기록 지점에서 끊겨도 PAUSED로 복구하고 보낸 조작은 UNKNOWN이 된다', (t) => {
  for (const [stop, unknown] of [
    ['PREPARED', 0],
    ['SENT', 1],
    ['EXECUTED', 1],
  ] as const) {
    const { store, connect } = open(t)
    store.createRun(run(), 0)
    const epoch = store.acquireLease('run-1', 1, 0, 100)!
    store.prepareAction(action(1), epoch, 1)
    if (stop !== 'PREPARED') store.markSent('a-1', epoch, 1)
    if (stop === 'EXECUTED') store.settleAction('a-1', 'SENT', 'EXECUTED', 1, { delivery: 'verified' })

    const next = connect()
    assert.deepEqual(next.recover(50), [], 'lease가 살아 있으면 다른 Pi의 실행이다')
    assert.deepEqual(next.recover(200), ['run-1'])
    assert.equal(next.getRun('run-1')?.state, 'PAUSED')
    assert.equal(next.unknownActions('run-1').length, unknown, stop)
  }
})

test('같은 조작이 변화 없이 이어진 횟수를 센다', (t) => {
  const { store } = open(t)
  store.createRun(run('run-1', { maxActions: 9 }), 0)
  const epoch = store.acquireLease('run-1', 1, 0, 1000)!
  const finish = (n: number, status: 'FAILED' | 'VERIFIED') => {
    store.prepareAction(action(n), epoch, 1)
    store.markSent(`a-${n}`, epoch, 1)
    store.settleAction(`a-${n}`, 'SENT', 'EXECUTED', 1)
    store.settleAction(`a-${n}`, 'EXECUTED', status, 1)
  }
  finish(1, 'VERIFIED')
  finish(2, 'FAILED')
  finish(3, 'FAILED')
  assert.equal(store.repeatCount('run-1', 'same'), 2)
  assert.equal(store.repeatCount('run-1', 'other'), 0)
})

test('체크포인트는 최신 것을 돌려주고 새 버전의 DB는 열지 않는다', (t) => {
  const { store, path } = open(t)
  store.createRun(run(), 0)
  for (const nextStep of ['열기', '저장']) {
    store.saveCheckpoint('run-1', { goal: 'g', targetId: 'app', doneSteps: [], nextStep }, 1)
  }
  assert.equal(store.latestCheckpoint('run-1')?.nextStep, '저장')
  const raw = new DatabaseSync(path)
  raw.exec('PRAGMA user_version = 99')
  raw.close()
  assert.throws(() => new SqliteStore(path), /새 버전/)
})
