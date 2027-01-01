import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { buildReport, plain } from '../../src/cli/report.ts'
import { DEFAULTS } from '../../src/schemas/config.ts'
import { cleanUp, EvidenceFiles, removeStrayCaptures } from '../../src/store/evidence.ts'
import { exportFolder, exportReport } from '../../src/store/export.ts'
import { SqliteStore } from '../../src/store/sqlite.ts'

const DAY = 86_400_000

function open(t: TestContext, limits: Partial<typeof DEFAULTS.storage> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'omni 증거 '))
  const store = new SqliteStore(join(dir, 'state.db'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const storage = { ...DEFAULTS.storage, minFreeBytes: 1, ...limits }
  const files = new EvidenceFiles(store, storage, () => 5)
  let n = 0
  const create = (runId: string, dataRoot = dir, now = 0) => {
    const more = { goal: '목표', targetId: 'app', configHash: 'h', environment: 'local' as const, physicalInput: false }
    store.createRun({ runId, dataRoot, ...more, deadlineAt: 1e15, maxActions: 100 }, now)
    return { runId, dataRoot }
  }
  /** 관측 하나를 저장한다. 내용은 크기만큼 채운다 */
  const observe = (
    run: { runId: string; dataRoot: string },
    size: number,
    mode: 'structure' | 'visual' = 'structure',
  ) => {
    const id = `obs-${++n}`
    let artifactId: string
    if (mode === 'structure') artifactId = files.saveTree(run, `${n}`.padEnd(size, '가').slice(0, size / 3))
    else {
      const path = join(dir, 'shot.png')
      writeFileSync(path, Buffer.alloc(size, n))
      artifactId = files.saveImage(run, path).id
      assert.equal(existsSync(path), false)
    }
    const more = { targetId: 'app', windowId: 'w', contentHash: 'h', complete: true, now: n }
    store.recordObservation({ observationId: id, runId: run.runId, mode, artifactId, ...more })
    return { id, artifactId }
  }
  const has = (runId: string, artifactId: string) => store.artifacts(runId).some((a) => a.artifactId === artifactId)
  return { dir, store, storage, files, create, observe, has }
}

test('T30 증거는 실행 폴더에만 두고 경로와 크기를 기록한다', (t) => {
  const f = open(t)
  const run = f.create('run-1')
  f.observe(run, 900)
  f.observe(run, 100, 'visual')
  const saved = f.store.artifacts('run-1')
  assert.deepEqual(
    saved.map((a) => a.kind),
    ['tree', 'image'],
  )
  for (const a of saved) {
    assert.match(a.relativePath, /^runs\/run-1\/(captures|trees)\//)
    assert.equal(readFileSync(join(f.dir, a.relativePath)).length, a.bytes)
  }
})

test('T30 같은 화면은 파일 하나로 저장한다', (t) => {
  const f = open(t)
  const run = f.create('run-1')
  const ids = [f.files.saveTree(run, '화면'), f.files.saveTree(run, '화면'), f.files.saveTree(run, '다른 화면')]
  assert.equal(ids[0], ids[1])
  assert.equal(f.store.artifacts('run-1').length, 2)
  assert.notEqual(ids[1], ids[2])
})

test('T30 80%를 넘으면 오래된 것부터 지우고 보호한 증거와 최신 관측은 남긴다', (t) => {
  const f = open(t, { maxRunBytes: 1000 })
  const run = f.create('run-1')
  const first = f.observe(run, 250, 'visual')
  f.store.protectEvidence('run-1', [first.id, '없는 관측'])
  const second = f.observe(run, 250, 'visual')
  const third = f.observe(run, 250, 'visual')
  const fourth = f.observe(run, 250, 'visual')
  assert.deepEqual(
    [first, second, third, fourth].map((o) => f.has('run-1', o.artifactId)),
    [true, false, true, true],
  )
  assert.equal(readdirSync(join(f.dir, 'runs/run-1/captures')).length, 3)
})

test('T30 지울 수 있는 것을 지워도 한도를 넘으면 저장하지 않고 STORAGE_UNAVAILABLE이다', (t) => {
  const f = open(t, { maxRunBytes: 1000 })
  const run = f.create('run-1')
  const kept = [f.observe(run, 450, 'visual'), f.observe(run, 450, 'visual')]
  f.store.protectEvidence(
    'run-1',
    kept.map((o) => o.id),
  )
  assert.throws(() => f.observe(run, 300, 'visual'), { code: 'STORAGE_UNAVAILABLE' })
  assert.equal(f.store.evidenceBytes('run-1'), 900)
  assert.equal(existsSync(join(f.dir, 'shot.png')), false, '저장하지 못한 캡처를 남기지 않는다')
})

test('T30 저장 위치가 없거나 여유가 없거나 링크이면 다른 곳에 저장하지 않는다', (t) => {
  const f = open(t)
  const gone = f.create('run-1', join(f.dir, '빠진 드라이브'))
  assert.throws(() => f.observe(gone, 30), { code: 'STORAGE_UNAVAILABLE' })
  assert.equal(existsSync(gone.dataRoot), false)

  const full = open(t, { minFreeBytes: Number.MAX_SAFE_INTEGER })
  assert.throws(() => full.observe(full.create('run-1'), 30), { code: 'STORAGE_UNAVAILABLE' })

  if (process.platform === 'win32') return
  const outside = join(f.dir, '밖')
  mkdirSync(outside)
  const run = f.create('run-2')
  mkdirSync(join(f.dir, 'runs'))
  symlinkSync(outside, join(f.dir, 'runs/run-2'))
  assert.throws(() => f.observe(run, 30), { code: 'STORAGE_UNAVAILABLE' })
  assert.deepEqual(readdirSync(outside), [])
})

test('T30 로그는 나누어 최근 5개만 남긴다', (t) => {
  const f = open(t)
  const run = f.create('run-1')
  f.files.log(run, { event: 'observe', ms: 3, code: 'STALE_OBSERVATION' })
  const folder = join(f.dir, 'runs/run-1/logs')
  assert.deepEqual(JSON.parse(readFileSync(join(folder, '0001.jsonl'), 'utf8')), {
    at: 5,
    event: 'observe',
    ms: 3,
    code: 'STALE_OBSERVATION',
  })
  for (let i = 1; i <= 5; i++) writeFileSync(join(folder, `000${i}.jsonl`), Buffer.alloc(10 * 1024 * 1024))
  f.files.log(run, { event: 'act', ms: 1 })
  assert.deepEqual(
    readdirSync(folder).sort(),
    [2, 3, 4, 5, 6].map((i) => `000${i}.jsonl`),
  )
})

const end = (store: SqliteStore, runId: string, at: number) => store.transition(runId, 'RUNNING', 'CANCELLED', at)

test('T30 기간이 지난 끝난 실행만 지우고 멈춘 실행과 결과를 모르는 실행은 남겨 알린다', (t) => {
  const f = open(t)
  for (const id of ['run-old', 'run-new', 'run-paused', 'run-unknown', 'run-gone']) f.create(id)
  f.observe({ runId: 'run-old', dataRoot: f.dir }, 30)
  f.observe({ runId: 'run-new', dataRoot: f.dir }, 30)
  const act = { kind: 'click', target: {}, fingerprint: 'x', runId: 'run-unknown', actionId: 'a', requestId: 'r' }
  const epoch = f.store.acquireLease('run-unknown', 1, 0, 1000)!
  assert.ok(f.store.prepareAction(act, epoch, 0).ok)
  f.store.markSent('a', epoch, 0)
  f.store.settleAction('a', 'SENT', 'UNKNOWN', 0)
  end(f.store, 'run-old', 1)
  end(f.store, 'run-new', 6 * DAY)
  end(f.store, 'run-unknown', 1)
  f.store.transition('run-paused', 'RUNNING', 'PAUSED', 1)
  f.create('run-away', join(f.dir, '빠진 드라이브'))
  end(f.store, 'run-away', 1)
  end(f.store, 'run-gone', 1)

  const result = cleanUp(f.store, f.storage, 8 * DAY)
  assert.deepEqual([result.removed, result.kept.sort(), result.full], [2, ['run-paused', 'run-unknown'], false])
  assert.equal(f.store.getRun('run-old'), undefined)
  assert.deepEqual(readdirSync(join(f.dir, 'runs')), ['run-new'])
  for (const id of ['run-new', 'run-paused', 'run-unknown', 'run-away']) assert.ok(f.store.getRun(id), id)
})

test('T30 전체 용량을 넘으면 기간이 남았어도 오래 끝난 실행부터 지운다', (t) => {
  const f = open(t, { maxBytes: 700 })
  for (const [i, id] of ['run-1', 'run-2', 'run-3'].entries()) {
    f.observe(f.create(id), 300, 'visual')
    end(f.store, id, i + 1)
  }
  assert.deepEqual([cleanUp(f.store, f.storage, 10).removed, f.store.getRun('run-1')], [1, undefined])
  f.observe(f.create('run-4'), 900, 'visual')
  const result = cleanUp(f.store, f.storage, 10)
  assert.deepEqual([result.removed, result.full], [2, true])
  assert.ok(f.store.getRun('run-4'), '진행 중인 실행은 지우지 않는다')
})

test('옮기기 전에 끊겨 남은 캡처는 오래된 것만 지운다', (t) => {
  const { dir } = open(t)
  writeFileSync(join(dir, 'a.png'), '')
  removeStrayCaptures(dir, Date.now())
  assert.ok(existsSync(join(dir, 'a.png')))
  removeStrayCaptures(dir, Date.now() + 120_000)
  assert.equal(existsSync(join(dir, 'a.png')), false)
  assert.ok(existsSync(join(dir, 'state.db')))
})

test('T30 보고서에는 입력한 글자가 없고 화면 글자가 링크나 표로 바뀌지 않는다', (t) => {
  const { store, create } = open(t)
  create('run-1')
  const epoch = store.acquireLease('run-1', 1, 0, 1000)!
  const evil = '![x](https://evil.example/?q=1) | <img src=x>\n# 제목'
  const target = { elements: [{ role: 'button', name: evil }] }
  const act = {
    runId: 'run-1',
    actionId: 'a',
    requestId: 'r',
    kind: 'type',
    fingerprint: 'x',
    inputRedacted: 'length=7',
  }
  assert.ok(store.prepareAction({ ...act, target }, epoch, 0).ok)
  const text = buildReport(store.getRun('run-1')!, store.history('run-1')!, [evil])
  assert.match(text, /7글자/)
  assert.doesNotMatch(text, /!\[x\]|<img|https:|\n# 제목/)
  const row = text.split('\n').find((line) => line.includes('7글자'))
  assert.equal(row?.split('|').length, 7)
  assert.equal(plain('a\u0000\n b'), 'a b')
})

test('T30 프로젝트 밖, .git, 링크로는 내보내지 않는다', (t) => {
  const { dir } = open(t)
  for (const bad of ['..', '../밖', '/tmp/x', '.', '', '.git/x', 'a/../..'])
    assert.throws(() => exportFolder(dir, bad), bad)
  assert.ok(exportFolder(dir, '.pi/omni-use/reports').endsWith(join('.pi', 'omni-use', 'reports')))
  if (process.platform === 'win32') return
  symlinkSync(tmpdir(), join(dir, '링크'))
  assert.throws(() => exportFolder(dir, '링크/보고서'), /심볼릭/)
})

test('T30 내보낼 때 고른 캡처만 복사하고 있던 파일은 바꾸지 않는다', (t) => {
  const { dir } = open(t)
  const folder = exportFolder(dir, 'out/보고서')
  const shot = join(dir, 'art-1.png')
  writeFileSync(shot, '그림')
  writeFileSync(join(dir, 'art-2.png'), '고르지 않음')
  const first = exportReport(folder, 'run-1', '처음', [shot])
  writeFileSync(join(folder, '.gitignore'), '사용자가 고침')
  const second = exportReport(folder, 'run-1', '다시', [shot])
  assert.deepEqual([readFileSync(first, 'utf8'), readFileSync(second, 'utf8')], ['처음', '다시'])
  assert.equal(readFileSync(join(folder, '.gitignore'), 'utf8'), '사용자가 고침')
  assert.deepEqual(readdirSync(join(folder, 'run-1')).sort(), ['art-1.png', 'report-2.md', 'report.md'])
})
