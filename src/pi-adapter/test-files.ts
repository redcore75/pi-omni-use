import { createHash } from 'node:crypto'
import { statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildPlan, buildTestReport, countVerdicts } from '../cli/test-report.ts'
import type { Run } from '../core/run.ts'
import { type Config, isWeb } from '../schemas/config.ts'
import { runSubfolder } from '../store/evidence.ts'
import type { Session } from './session.ts'

const DAY_MS = 86_400_000
const MAX_SHOWN = 20

/** 실행 폴더에 쓰고 보존 기간을 정한다 */
export function saveReport(session: Session, run: Run, name: 'report' | 'plan', body: string): string {
  const path = join(runSubfolder(run, 'report'), `${name}.md`)
  writeFileSync(path, body, { mode: 0o600 })
  session.store().addArtifact(
    {
      artifactId: `${name === 'report' ? 'rep' : 'plan'}-${run.runId}`,
      runId: run.runId,
      kind: 'report',
      relativePath: `runs/${run.runId}/report/${name}.md`,
      sha256: createHash('sha256').update(body).digest('hex'),
      bytes: statSync(path).size,
      protected: true,
    },
    Date.now() + (session.config?.storage.retentionDays ?? 7) * DAY_MS,
  )
  return path
}

const isLocal = (url: string) =>
  /^(localhost|127\.0\.0\.1|\[::1\]|.*\.(localhost|test|local))$/.test(new URL(url).hostname)

/** 플랜을 저장하고 사용자에게 물을 내용을 만든다 */
export function savePlan(session: Session, run: Run, config: Config): { text: string; ask: boolean } {
  const { tests } = session.store()
  const test = tests.getTest(run.runId)
  const cases = tests.cases(run.runId)
  const gaps = session.tests?.gaps(run.runId)
  if (!test || !gaps) throw new Error('플랜이 없습니다.')
  // 실제로 쓰는 사이트일 수 있으면 자동 진행으로 설정했어도 묻는다
  const remote = config.targets.filter(isWeb).filter((t) => cases.some((c) => c.targetId === t.id) && !isLocal(t.url))
  const system = cases.some((c) => c.kind === 'system')
  const { systemTasks } = config.test
  const notes = [
    ...remote.map(
      (t) => `${new URL(t.url).host}은(는) 이 PC 밖의 사이트다. 데이터를 만들거나 지우는 케이스가 있는지 확인한다`,
    ),
    ...(system ? ['시스템 앱의 케이스는 이 PC의 상태를 바꿀 수 있다. 가상 머신에서 실행하는 것을 권한다'] : []),
    ...(system && systemTasks.some((t) => t.role === 'backup')
      ? systemTasks.filter((t) => t.role !== 'task' && t.role).map((t) => `먼저 백업하고 끝나면 복원한다: ${t.id}`)
      : system
        ? ['백업 작업이 등록되지 않아 끝난 뒤 되돌리지 못한다']
        : []),
  ]
  const path = saveReport(session, run, 'plan', buildPlan(run, test, cases, gaps, notes))
  const missing = gaps.sectionsWithoutCase.length + gaps.casesWithoutSource.length + gaps.unreadFiles.length
  const text = [
    `케이스 ${cases.length}개`,
    ...cases.slice(0, MAX_SHOWN).map((c) => `${c.seq}. ${c.title}`),
    ...(cases.length > MAX_SHOWN ? [`외 ${cases.length - MAX_SHOWN}개`] : []),
    ...(test.plan.questions ? [`질문과 가정: ${test.plan.questions}`] : []),
    ...notes,
    ...(missing ? [`근거가 없는 케이스나 케이스가 없는 문서 항목이 ${missing}건 있습니다.`] : []),
    `전체 플랜: ${path}`,
  ].join('\n')
  return { text, ask: config.test.planApproval === 'ask' || remote.length > 0 || system }
}

/** 테스트 실행이면 그 보고서. 아니면 없다 */
export function testReport(session: Session, run: Run, exported: readonly string[] = []): string | undefined {
  const store = session.store()
  const test = store.tests.getTest(run.runId)
  const history = store.history(run.runId)
  if (!test || !history) return undefined
  const [environment = {}] = store.events<Record<string, string>>(run.runId, 'environment')
  return buildTestReport(
    run,
    history,
    {
      test,
      cases: store.tests.cases(run.runId),
      defects: store.tests.defects(run.runId),
      docs: store.tests.docs(run.runId),
      changedDocs: store.events<{ path: string }>(run.runId, 'doc_changed').map((e) => e.path),
      webErrors: store.webErrors(run.runId),
      webGaps: store.webGaps(run.runId),
      environment,
      unrestored: session.tests?.unrestored(run.runId) ?? [],
    },
    exported,
  )
}

/** 끝난 이유와 상관없이 그때까지의 결과로 보고서를 만들고 알릴 내용을 돌려준다 */
export function finishTest(session: Session, run: Run): string {
  const store = session.store()
  const lines = [countVerdicts(store.tests.cases(run.runId)).text]
  const left = session.tests?.unrestored(run.runId) ?? []
  if (left.length) lines.push(`복원하지 못했습니다. 등록한 작업을 직접 실행하세요: ${left.join(', ')}`)
  try {
    for (const path of session.docs?.changed() ?? [])
      store.addEvent(run.runId, 'doc_changed', 'warn', { path }, Date.now())
    const body = testReport(session, run)
    if (body) lines.push(`보고서: ${saveReport(session, run, 'report', body)}`, '프로젝트로 내보내려면 /cu-report')
  } catch {
    lines.push('보고서를 저장하지 못했습니다. 저장 위치를 확인하고 /cu-report로 다시 만드세요.')
  }
  return lines.join('\n')
}
